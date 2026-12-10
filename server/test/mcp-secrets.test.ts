import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import session from "express-session";
import type { Server } from "node:http";
import { EventEmitter } from "node:events";

// The secrets vault over MCP, end to end against the test database: the git host
// and the cluster's Secrets are fakes. What matters: no tool ever returns a value,
// each needs its own scope, every set/delete is audited without the value, and an
// import from a Kubernetes Secret reaches only Secrets marked for it.

const k = vi.hoisted(() => ({
  /** Secrets in da_boss's namespace: name → { labels, data (plaintext; encoded on read) }. */
  secrets: new Map<string, { labels?: Record<string, string>; data: Record<string, string> }>(),
  /** Secrets the boss's RBAC doesn't let it read. */
  forbidden: new Set<string>(),
}));
vi.mock("@kubernetes/client-node", async (original) => {
  const real = await original<typeof import("@kubernetes/client-node")>();
  const core = {
    readNamespacedSecret: async ({ name }: { name: string }) => {
      if (k.forbidden.has(name)) throw Object.assign(new Error("forbidden"), { code: 403 });
      const s = k.secrets.get(name);
      if (!s) throw Object.assign(new Error("not found"), { code: 404 });
      return {
        metadata: { name, labels: s.labels },
        data: Object.fromEntries(Object.entries(s.data).map(([key, v]) => [key, Buffer.from(v).toString("base64")])),
      };
    },
  };
  class KubeConfig {
    loadFromCluster() {}
    makeApiClient() { return core; }
  }
  return { ...real, KubeConfig };
});

const { AgentManager } = await import("../src/agent/manager.js");
const { createRouter } = await import("../src/api/router.js");
const queries = await import("../src/db/queries.js");
const { generateToken } = await import("../src/api/tokens.js");
const { LocalAesCipher, setCipher, getCipher } = await import("../src/crypto/cipher.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");

const KEY = Buffer.alloc(32, 7).toString("base64");
const REPO = "https://github.com/example/app";
const PIPELINE = `phases:
  test:
    command: npm test
  deploy:
    command: ./deploy.sh
    gate: human
    requires: [CLOUD_KEY, STORE_TOKEN]
  publish:
    command: ./publish.sh
    requires: [STORE_TOKEN]
`;
const PLAINTEXT = "s3cr3t-value-that-must-never-come-back";

function startApp(): Promise<{ server: Server; port: number }> {
  const manager = new AgentManager(new EventEmitter());
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "s", resave: false, saveUninitialized: false }));
  app.use(createRouter(manager));
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

async function mintToken(scopes: string, userId = "usr_ops"): Promise<string> {
  const { token, hash } = generateToken();
  await queries.createApiToken({ user_id: userId, name: "ops", token_hash: hash, scopes });
  return token;
}

async function connect(port: number, token: string) {
  const client = new Client({ name: "t", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function stubGitHub(files: Record<string, string>) {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://api.github.com/")) return real(input, init);
    const m = /\/contents\/\.daboss\/pipeline\.yaml\?ref=([^&]+)/.exec(url);
    const text = m ? files[decodeURIComponent(m[1])] : undefined;
    return text ? json(200, { content: Buffer.from(text).toString("base64"), encoding: "base64" }) : json(404, {});
  }));
}

type ToolResult = { content: unknown; isError?: boolean };
const body = (res: ToolResult) => JSON.parse((res.content as Array<{ text: string }>)[0].text);
const text = (res: ToolResult) => JSON.stringify(res.content);
const call = (c: Awaited<ReturnType<typeof connect>>, name: string, args: Record<string, unknown> = {}) =>
  c.callTool({ name, arguments: args }) as Promise<ToolResult>;

describe("MCP secrets vault", () => {
  let server: Server;
  let port: number;
  beforeEach(async () => {
    setCipher(new LocalAesCipher(KEY));
    k.secrets.clear();
    k.forbidden.clear();
    ({ server, port } = await startApp());
    await queries.createUser({ id: "usr_ops", email: "ops@test.co", role: "member" });
    await queries.upsertUserGitCredential("usr_ops", await getCipher().encrypt("ghp_ops"));
    stubGitHub({ main: PIPELINE });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); server?.close(); });

  it("each tool needs its own scope; the secrets scopes are not implied by the others", async () => {
    const c = await connect(port, await mintToken("mcp,agent:create,agent:read,agent:control,review:create,review:read"));
    for (const [tool, args, scope] of [
      ["list_secrets", {}, "secrets:read"],
      ["check_pipeline_secrets", { repo_url: REPO }, "secrets:read"],
      ["set_secret", { name: "X", value: "v" }, "secrets:write"],
      ["delete_secret", { name: "X" }, "secrets:write"],
    ] as const) {
      const res = await call(c, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(text(res)).toContain(`lacks the '${scope}' scope`);
    }
    // A read-only token can't write.
    const r = await connect(port, await mintToken("mcp,secrets:read"));
    expect(text(await call(r, "set_secret", { name: "X", value: "v" }))).toContain("lacks the 'secrets:write' scope");
    expect(await queries.listUserSecrets("usr_ops")).toEqual([]);
  });

  it("sets a value, lists names with times and source and the phases requiring them, never the value", async () => {
    const c = await connect(port, await mintToken("mcp,secrets:read,secrets:write"));
    const set = await call(c, "set_secret", { name: "STORE_TOKEN", value: PLAINTEXT });
    expect(body(set)).toEqual({ name: "STORE_TOKEN", source: "value", replaced: false });
    expect(text(set)).not.toContain(PLAINTEXT);

    // Stored encrypted and readable by the pipeline path.
    const stored = await queries.getUserSecret("usr_ops", "STORE_TOKEN");
    expect(stored!.ciphertext).not.toContain(PLAINTEXT);
    expect(await getCipher().decrypt({ ciphertext: stored!.ciphertext, nonce: stored!.nonce, keyRef: stored!.key_ref })).toBe(PLAINTEXT);

    const list = await call(c, "list_secrets", { repo_url: REPO });
    expect(text(list)).not.toContain(PLAINTEXT);
    const out = body(list);
    expect(out.secrets).toHaveLength(1);
    expect(out.secrets[0]).toMatchObject({ name: "STORE_TOKEN", source: "value" });
    expect(out.secrets[0].created_at).toBeTruthy();
    expect(out.secrets[0].updated_at).toBeTruthy();
    expect(out.secrets[0].required_by).toEqual([
      { repo_url: REPO, ref: "main", phase: "deploy" },
      { repo_url: REPO, ref: "main", phase: "publish" },
    ]);
    expect(out.missing).toEqual([{ name: "CLOUD_KEY", repo_url: REPO, ref: "main", phases: ["deploy"] }]);

    // Replacing says so.
    expect(body(await call(c, "set_secret", { name: "STORE_TOKEN", value: "other" })).replaced).toBe(true);
  });

  it("audits every set and delete: who, which name, the source, never the value", async () => {
    const c = await connect(port, await mintToken("mcp,secrets:read,secrets:write"));
    await call(c, "set_secret", { name: "STORE_TOKEN", value: PLAINTEXT });
    await call(c, "set_secret", { name: "STORE_TOKEN", value: PLAINTEXT + "2" });
    expect(body(await call(c, "delete_secret", { name: "STORE_TOKEN" }))).toEqual({ name: "STORE_TOKEN", deleted: true });
    expect((await call(c, "delete_secret", { name: "STORE_TOKEN" })).isError).toBe(true);

    const audit = (await queries.getAuditLog(10)).filter((a) => a.target_type === "secret").reverse();
    expect(audit.map((a) => [a.action, a.target_id, a.user_id])).toEqual([
      ["secret.create", "STORE_TOKEN", "usr_ops"],
      ["secret.update", "STORE_TOKEN", "usr_ops"],
      ["secret.delete", "STORE_TOKEN", "usr_ops"],
    ]);
    expect(audit[0].details).toBe("source=value");
    expect(JSON.stringify(audit)).not.toContain(PLAINTEXT);
    expect(await queries.listUserSecrets("usr_ops")).toEqual([]);
  });

  it("imports a key from a labelled Kubernetes Secret, so the value never passes through the caller", async () => {
    k.secrets.set("pipeline-creds", { labels: { "daboss.io/secret-import": "allow" }, data: { "cloud-key": PLAINTEXT } });
    const c = await connect(port, await mintToken("mcp,secrets:read,secrets:write"));
    const res = await call(c, "set_secret", { name: "CLOUD_KEY", from_k8s_secret: { secret: "pipeline-creds", key: "cloud-key" } });
    expect(body(res)).toEqual({ name: "CLOUD_KEY", source: "k8s:pipeline-creds/cloud-key", replaced: false });
    expect(text(res)).not.toContain(PLAINTEXT);
    const stored = await queries.getUserSecret("usr_ops", "CLOUD_KEY");
    expect(await getCipher().decrypt({ ciphertext: stored!.ciphertext, nonce: stored!.nonce, keyRef: stored!.key_ref })).toBe(PLAINTEXT);
    expect((await queries.listUserSecrets("usr_ops"))[0].source).toBe("k8s:pipeline-creds/cloud-key");
  });

  it("refuses an import from a Secret not marked for it, da_boss's own Secret, a missing key, or one it may not read", async () => {
    k.secrets.set("unlabelled", { data: { k: PLAINTEXT } });
    k.secrets.set("daboss-app", { labels: { "daboss.io/secret-import": "allow" }, data: { DABOSS_CIPHER_KEY: PLAINTEXT } });
    k.secrets.set("ok", { labels: { "daboss.io/secret-import": "allow" }, data: { present: PLAINTEXT } });
    k.forbidden.add("locked");
    const c = await connect(port, await mintToken("mcp,secrets:write"));
    const tryImport = (secret: string, key: string) => call(c, "set_secret", { name: "X", from_k8s_secret: { secret, key } });

    for (const [secret, key, why] of [
      ["unlabelled", "k", "not labelled daboss.io/secret-import=allow"],
      ["daboss-app", "DABOSS_CIPHER_KEY", "da_boss's own Secret"],
      ["ok", "absent", "has no key 'absent'. Keys: present"],
      ["locked", "k", "grant its service account 'get'"],
      ["nope", "k", "No Secret 'nope'"],
    ] as const) {
      const res = await tryImport(secret, key);
      expect(res.isError, secret).toBe(true);
      expect(text(res)).toContain(why);
      expect(text(res)).not.toContain(PLAINTEXT);
    }
    // Exactly one source.
    expect(text(await call(c, "set_secret", { name: "X" }))).toContain("exactly one of");
    expect(text(await call(c, "set_secret", { name: "X", value: "v", from_k8s_secret: { secret: "ok", key: "present" } }))).toContain("exactly one of");
    expect(text(await call(c, "set_secret", { name: "bad name!", value: "v" }))).toContain("Invalid secret name");
    expect(await queries.listUserSecrets("usr_ops")).toEqual([]);
  });

  it("check_pipeline_secrets says which required secrets are missing, whose vault main-watch reads, and what a missing one does", async () => {
    const c = await connect(port, await mintToken("mcp,secrets:read,secrets:write"));
    await call(c, "set_secret", { name: "STORE_TOKEN", value: "v" });
    // Another user worked in the repo most recently: main-watch runs it as them.
    await queries.createUser({ id: "usr_dev", email: "dev@test.co", role: "member" });
    await queries.upsertUserGitCredential("usr_dev", await getCipher().encrypt("ghp_dev"));
    await queries.insertPipelineRun({ id: "run_1", repoUrl: REPO, ref: "main", phase: "test", status: "passed", createdByUserId: "usr_dev", agentId: null });

    const out = body(await call(c, "check_pipeline_secrets", { repo_url: REPO }));
    expect(out).toMatchObject({
      repo_url: REPO, ref: "main", vault_of: "ops@test.co",
      phases: [
        { phase: "deploy", requires: ["CLOUD_KEY", "STORE_TOKEN"], missing: ["CLOUD_KEY"] },
        { phase: "publish", requires: ["STORE_TOKEN"], missing: [] },
      ],
      missing: ["CLOUD_KEY"],
      main_watch_runs_as: "dev@test.co",
    });
    expect(out.notes.join(" ")).toContain("before any run or pod is created");
    expect(out.notes.join(" ")).toContain("main-watch runs this repo as another user");

    // A branch's file: the names it will need once it is on main.
    stubGitHub({ main: PIPELINE, "feat/x": PIPELINE.replace("[STORE_TOKEN]\n", "[STORE_TOKEN, NEW_ONE]\n") });
    const branch = body(await call(c, "check_pipeline_secrets", { repo_url: REPO, ref: "feat/x" }));
    expect(branch.missing).toEqual(["CLOUD_KEY", "NEW_ONE"]);
    expect(branch.notes.join(" ")).toContain("'feat/x' is not main");

    // No pipeline file at that ref.
    const none = await call(c, "check_pipeline_secrets", { repo_url: REPO, ref: "gone" });
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("No .daboss/pipeline.yaml at 'gone'");
  });

  it("setUserSecret and deleteUserSecretAudited (what the browser routes call) audit too", async () => {
    const { setUserSecret, deleteUserSecretAudited } = await import("../src/secrets/vault.js");
    await setUserSecret("usr_ops", "A", PLAINTEXT, "value", "10.0.0.1");
    await deleteUserSecretAudited("usr_ops", "A", "10.0.0.1");
    const audit = (await queries.getAuditLog(10)).filter((a) => a.target_type === "secret");
    expect(audit.map((a) => a.action).sort()).toEqual(["secret.create", "secret.delete"]);
    expect(JSON.stringify(audit)).not.toContain(PLAINTEXT);
  });
});
