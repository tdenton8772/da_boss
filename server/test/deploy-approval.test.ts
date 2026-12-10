import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Per-repo deploy approval (pipeline/approval.ts): set in da_boss by an admin, never
// in the repo. A repo at 'required' (the default) can't get a phase other than its
// tests run without a person, by any route: the pipeline file's gate, `after:`
// chaining, a push, an MCP call, or a token limited to other repos. The git host,
// the pod launcher, the image builder and the deploy review are fakes; the
// database, the HTTP routes and the MCP server are real.

const h = vi.hoisted(() => ({
  /** The pipeline file the host serves, by ref ("main" or a branch). */
  files: {} as Record<string, string>,
  /** Every pod launch: the run and the command it was given. */
  launched: [] as Array<{ runId: string; command: string }>,
  reviews: [] as string[],
}));

vi.mock("../src/forge/github.js", async (original) => ({
  ...(await original<typeof import("../src/forge/github.js")>()),
  getFileContents: async (_repo: string, _path: string, ref: string | undefined) => h.files[ref ?? "main"] ?? h.files.main ?? null,
  getRepoAccess: async () => ({ ok: true, status: 200 }),
}));
vi.mock("../src/agent/pod-dispatcher.js", async (original) => ({
  ...(await original<typeof import("../src/agent/pod-dispatcher.js")>()),
  launchPipelineRunner: async (o: { runId: string; command: string }) => { h.launched.push({ runId: o.runId, command: o.command }); },
}));
vi.mock("../src/agent/image-builder.js", async (original) => ({
  ...(await original<typeof import("../src/agent/image-builder.js")>()),
  ensurePipelineImages: async () => {},
}));
vi.mock("../src/pipeline/review.js", async (original) => ({
  ...(await original<typeof import("../src/pipeline/review.js")>()),
  produceReview: async (runId: string) => { h.reviews.push(runId); },
}));

import express from "express";
import session from "express-session";
import request from "supertest";
import type { Server } from "node:http";
import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentManager } from "../src/agent/manager.js";
import { createRouter } from "../src/api/router.js";
import * as queries from "../src/db/queries.js";
import { getPool } from "../src/db/index.js";
import { LocalAesCipher, setCipher } from "../src/crypto/cipher.js";
import { generateToken } from "../src/api/tokens.js";
import { parsePipeline, applyTrustedPolicy } from "../src/pipeline/config.js";
import { getDeployApproval, setDeployApproval, repoKey, tokenMayDeploy } from "../src/pipeline/approval.js";
import { resolvePhase, launchResolved, runPhase, runPhasesAfter, listPushPhases } from "../src/pipeline/service.js";
import { deployAgentBranch } from "../src/pipeline/deploy-agent.js";

const REPO = "https://github.com/example/site";
const OTHER = "https://github.com/example/extension";
const USER = "usr_owner";
const KEY = Buffer.alloc(32, 7).toString("base64");

const PIPELINE = `
phases:
  test:
    command: npm test
  deploy:
    command: ./deploy.sh
    agent: false
  publish:
    command: ./publish.sh
    after: test
  refresh:
    command: ./refresh.sh
    after: deploy
  ship:
    command: ./ship.sh
    on_push: true
    needs: [test]
`;

const admin = { userId: USER, email: "owner@example.test" };
const allow = (repo = REPO) => setDeployApproval(repo, "not_required", admin, null);
const runRow = async (id: string) => (await queries.getPipelineRun(id))!;
const runsOf = async () => (await getPool().query<{ id: string; phase: string; status: string }>("SELECT id, phase, status FROM pipeline_runs")).rows;
const auditOf = async (action: string) =>
  (await getPool().query<{ target_id: string; details: string }>("SELECT target_id, details FROM audit_log WHERE action = $1", [action])).rows;

beforeEach(async () => {
  setCipher(new LocalAesCipher(KEY));
  await queries.createUser({ id: USER, email: admin.email });
  await queries.upsertUserGitCredential(USER, await new LocalAesCipher(KEY).encrypt("token"));
  Object.assign(h, { files: { main: PIPELINE }, launched: [], reviews: [] });
});

describe("the setting", () => {
  it("is 'required' for a repo nobody set, and one key covers every spelling of a repo", async () => {
    expect(await getDeployApproval(REPO)).toBe("required");
    await allow("git@github.com:Example/Site.git");
    for (const u of [REPO, `${REPO}.git`, `${REPO}/`, "https://github.com/EXAMPLE/site"]) {
      expect(await getDeployApproval(u)).toBe("not_required");
    }
    expect(await getDeployApproval(OTHER)).toBe("required");
    expect(repoKey("ssh://git@github.com/example/site.git")).toBe(REPO);
  });

  it("is audited with the old and new values, and an unknown value is refused", async () => {
    await allow();
    expect(await auditOf("repo_policy.set")).toEqual([{ target_id: REPO, details: "deploy_approval required → not_required" }]);
    await expect(setDeployApproval(REPO, "none", admin, null)).rejects.toThrow(/must be one of required, not_required/);
  });

  it("an unreadable stored value counts as 'required' (fail closed)", async () => {
    await queries.upsertRepoPolicy(repoKey(REPO), REPO, "sometimes", null);
    expect(await getDeployApproval(REPO)).toBe("required");
  });
});

describe("a repo at 'required'", () => {
  it("holds a phase whose file says gate: auto for a person: a review card, no pod", async () => {
    const { runId, gated } = await runPhase({ userId: USER, repoUrl: REPO, ref: "main", phaseName: "deploy" });
    expect(gated).toBe(true);
    expect((await runRow(runId)).status).toBe("pending_review");
    expect(h.launched).toEqual([]);
  });

  it("still runs its tests without a person", async () => {
    const { gated } = await runPhase({ userId: USER, repoUrl: REPO, ref: "main", phaseName: "test" });
    expect(gated).toBe(false);
    expect(h.launched).toHaveLength(1);
  });

  it("no launch goes ahead without an approval, and the refusal says who can change it", async () => {
    const r = await resolvePhase(USER, REPO, "main", "deploy");
    expect(r.heldBy).toBe("repo");
    await expect(launchResolved("run_x", REPO, "main", r)).rejects.toMatchObject({
      status: 403, message: expect.stringContaining("an admin can set the repo to 'not_required'"),
    });
    expect(h.launched).toEqual([]);
    await launchResolved("run_x", REPO, "main", r, undefined, { approvedBy: "owner@example.test" });
    expect(h.launched).toHaveLength(1);
  });

  it("an `after:` phase doesn't start after a run nobody approved (a test), and does after an approved one", async () => {
    await queries.insertPipelineRun({ id: "run_t", repoUrl: REPO, ref: "main", phase: "test", status: "passed", createdByUserId: USER });
    expect(await runPhasesAfter(await runRow("run_t"))).toEqual([]);
    expect(h.launched).toEqual([]);
    expect((await runsOf()).map((r) => r.phase)).toEqual(["test"]); // not even a run row

    await queries.insertPipelineRun({ id: "run_d", repoUrl: REPO, ref: "main", phase: "deploy", status: "passed", createdByUserId: USER });
    expect(await runPhasesAfter(await runRow("run_d"))).toEqual([]); // passed, but nobody approved it
    await queries.setPipelineRunApprovedBy("run_d", "owner@example.test");
    const started = await runPhasesAfter(await runRow("run_d"));
    expect(started.map((s) => s.phase)).toEqual(["refresh"]);
    expect(h.launched.map((l) => l.command)).toEqual(["./refresh.sh"]);
  });

  it("main-watch gets no push-triggered phases", async () => {
    expect(await listPushPhases(USER, REPO, "main")).toEqual([]);
    await allow();
    expect(await listPushPhases(USER, REPO, "main")).toEqual([{ phase: "ship", needs: ["test"] }]);
  });

  it("a branch deploy without a person (a token) is refused before any run exists; a person's click goes", async () => {
    const manager = new AgentManager(new EventEmitter());
    const agent = { id: "ag_1", repo_url: REPO, branch: "feat/x", created_by_user_id: USER } as Parameters<typeof deployAgentBranch>[1];
    await expect(deployAgentBranch(manager, agent)).rejects.toMatchObject({ status: 403 });
    expect(await runsOf()).toEqual([]);
    const { runId } = await deployAgentBranch(manager, agent, { approvedBy: "owner@example.test" });
    expect((await runRow(runId)).approved_by).toBe("owner@example.test");
    expect(h.launched).toHaveLength(1);
  });

  it("a branch's pipeline file can't make itself push-triggered", () => {
    const branch = parsePipeline(`phases:\n  ship:\n    command: x\n    on_push: true\n`).phases.ship;
    expect(applyTrustedPolicy(branch, undefined, "feat/x").on_push).toBe(false);
  });
});

describe("a repo at 'not_required'", () => {
  beforeEach(() => allow());

  it("runs a gate: auto phase at once, as before", async () => {
    const { gated } = await runPhase({ userId: USER, repoUrl: REPO, ref: "main", phaseName: "deploy" });
    expect(gated).toBe(false);
    expect(h.launched.map((l) => l.command)).toEqual(["./deploy.sh"]);
  });

  it("the file can still ask for more: gate: human holds the phase, and a token's branch deploy of it is refused", async () => {
    h.files.main = PIPELINE.replace("    agent: false\n", "    agent: false\n    gate: human\n");
    const r = await resolvePhase(USER, REPO, "main", "deploy");
    expect(r.heldBy).toBe("file");
    await expect(launchResolved("run_x", REPO, "main", r)).rejects.toMatchObject({ status: 403 });
    const agent = { id: "ag_1", repo_url: REPO, branch: "feat/x", created_by_user_id: USER } as Parameters<typeof deployAgentBranch>[1];
    await expect(deployAgentBranch(new AgentManager(new EventEmitter()), agent)).rejects.toMatchObject({ status: 403 });
  });

  it("an `after: test` phase starts once the test passed", async () => {
    await queries.insertPipelineRun({ id: "run_t", repoUrl: REPO, ref: "main", phase: "test", status: "passed", createdByUserId: USER });
    expect((await runPhasesAfter(await runRow("run_t"))).map((s) => s.phase)).toEqual(["publish"]);
  });
});

describe("the pipeline file's on_push", () => {
  it("is refused on a test phase, with gate: human, with after:, and needs must name test phases", () => {
    expect(() => parsePipeline(`phases:\n  test:\n    command: x\n    on_push: true\n`)).toThrow(/test phases already run on every push/);
    expect(() => parsePipeline(`phases:\n  d:\n    command: x\n    on_push: true\n    gate: human\n`)).toThrow(/on_push and gate: human/);
    expect(() => parsePipeline(`phases:\n  test:\n    command: x\n  d:\n    command: x\n    on_push: true\n    after: test\n`)).toThrow(/on_push and after/);
    expect(() => parsePipeline(`phases:\n  lint:\n    command: x\n  d:\n    command: x\n    on_push: true\n    needs: [lint]\n`)).toThrow(/not a test phase/);
    expect(() => parsePipeline(`phases:\n  test:\n    command: x\n  d:\n    command: x\n    needs: [test]\n`)).toThrow(/only applies with on_push/);
  });
});

// ── Over HTTP: the admin setting, and the MCP surface ────────────────
function startApp(): Promise<{ server: Server; port: number; app: express.Express }> {
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "s", resave: false, saveUninitialized: false }));
  app.use(createRouter(new AgentManager(new EventEmitter())));
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, app }));
  });
}

async function mint(scopes: string, deployRepos: string | null = null, role = "admin"): Promise<string> {
  await queries.createUser({ id: "usr_bot", email: "bot@example.test", role }).catch(() => {});
  const { token, hash } = generateToken();
  await queries.createApiToken({ user_id: "usr_bot", name: "bot", token_hash: hash, scopes, deploy_repos: deployRepos });
  return token;
}

async function connect(port: number, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0].text);

describe("over HTTP", () => {
  let server: Server;
  let port: number;
  let app: express.Express;
  beforeEach(async () => { ({ server, port, app } = await startApp()); });
  afterEach(() => { server?.close(); });

  it("only an admin signed in to da_boss sets a repo's deploy approval: not a member, not a token", async () => {
    // Registered users: the first is an admin. (USER, created directly, isn't one.)
    await getPool().query("DELETE FROM user_git_credentials WHERE user_id = $1", [USER]);
    await getPool().query("DELETE FROM users WHERE id = $1", [USER]);
    const adminAgent = request.agent(app);
    await adminAgent.post("/api/auth/register").send({ email: "a@example.test", password: "password123", displayName: "A" }).expect(201);
    const member = request.agent(app);
    await member.post("/api/auth/register").send({ email: "m@example.test", password: "password123", displayName: "M" }).expect(201);

    await member.put("/api/admin/repo-policies").send({ repo_url: REPO, deploy_approval: "not_required" }).expect(403);
    const token = await mint("*");
    await request(app).put("/api/admin/repo-policies").set("Authorization", `Bearer ${token}`)
      .send({ repo_url: REPO, deploy_approval: "not_required" }).expect(403);
    expect(await getDeployApproval(REPO)).toBe("required");

    await adminAgent.put("/api/admin/repo-policies").send({ repo_url: REPO, deploy_approval: "nope" }).expect(400);
    await adminAgent.put("/api/admin/repo-policies").send({ repo_url: REPO, deploy_approval: "not_required" }).expect(200);
    expect(await getDeployApproval(REPO)).toBe("not_required");
    const listed = await member.get("/api/repo-policies").expect(200);
    expect(listed.body.default).toBe("required");
    expect(listed.body.repos.map((r: { repo_key: string }) => r.repo_key)).toEqual([REPO]);

    await adminAgent.delete("/api/admin/repo-policies").send({ repo_url: REPO }).expect(200);
    expect(await getDeployApproval(REPO)).toBe("required");
    expect((await auditOf("repo_policy.clear"))[0].details).toContain("not_required → required");
  });

  it("a token never approves a gated run", async () => {
    await queries.insertPipelineRun({ id: "run_g", repoUrl: REPO, ref: "main", phase: "deploy", status: "pending_approval", createdByUserId: USER });
    const token = await mint("*");
    await request(app).post("/api/pipeline/runs/run_g/approve").set("Authorization", `Bearer ${token}`).expect(403);
    expect((await runRow("run_g")).status).toBe("pending_approval");
    expect(h.launched).toEqual([]);
  });

  it("MCP deploy_branch: refused at 'required'; at 'not_required' only on a token's deploy repos", async () => {
    await queries.insertAgent({
      id: "ag_site", name: "c", prompt: "p", cwd: "/work", state: "completed", priority: "medium", permission_mode: "default",
      sdk_session_id: null, model: null, max_turns: null, max_budget_usd: null, error_message: null, supervisor_instructions: "",
      permission_policy: "auto", created_by_user_id: USER, repo_url: REPO, repo_ref: "main", branch: "feat/x",
      service_account: null, worker_image: null, adopted_ref: null, size: null,
    } as Parameters<typeof queries.insertAgent>[0]);

    const unlimited = await connect(port, await mint("mcp,agent:control,review:read"));
    let res = await unlimited.callTool({ name: "deploy_branch", arguments: { agent_id: "ag_site" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/deploy approval is 'required'/);
    expect(await runsOf()).toEqual([]);
    expect(JSON.parse(text(await unlimited.callTool({ name: "get_deploy_policy", arguments: { repo_url: REPO } }))))
      .toMatchObject({ deploy_approval: "required", this_token_may_deploy: false });

    await allow();
    const elsewhere = await connect(port, await mint("mcp,agent:control,review:read", OTHER));
    res = await elsewhere.callTool({ name: "deploy_branch", arguments: { agent_id: "ag_site" } });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/may not start deploys on/);
    expect(await runsOf()).toEqual([]);

    const here = await connect(port, await mint("mcp,agent:control,review:read", repoKey(`${REPO}.git`)));
    res = await here.callTool({ name: "deploy_branch", arguments: { agent_id: "ag_site" } });
    expect(res.isError).toBeFalsy();
    expect(h.launched.map((l) => l.command)).toEqual(["./deploy.sh"]);
    for (const c of [unlimited, elsewhere, here]) await c.close();
  });

  it("a token minted with deploy repos stores them as repo keys, audited; one minted without isn't limited", async () => {
    const owner = request.agent(app);
    await owner.post("/api/auth/register").send({ email: "o@example.test", password: "password123", displayName: "O" }).expect(201);
    const made = await owner.post("/api/tokens").send({ name: "op", scopes: ["mcp"], deploy_repos: ["git@github.com:example/site.git"] }).expect(201);
    expect(made.body.deploy_repos).toEqual([REPO]);
    expect((await auditOf("token.create")).at(-1)!.details).toContain(`deploy_repos=[${REPO}]`);
    const none = await owner.post("/api/tokens").send({ name: "op2", scopes: ["mcp"], deploy_repos: [] }).expect(201);
    expect(none.body.deploy_repos).toEqual([]);
    const plain = await owner.post("/api/tokens").send({ name: "op3", scopes: ["mcp"] }).expect(201);
    expect(plain.body.deploy_repos).toBeNull();
    await owner.post("/api/tokens").send({ name: "bad", scopes: ["mcp"], deploy_repos: "x" }).expect(400);

    expect(tokenMayDeploy(null, OTHER)).toBe(true);
    expect(tokenMayDeploy([], REPO)).toBe(false);
    expect(tokenMayDeploy([REPO], `${REPO}.git`)).toBe(true);
  });
});
