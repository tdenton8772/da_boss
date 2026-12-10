import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import session from "express-session";
import type { Server } from "node:http";
import { EventEmitter } from "node:events";
import { AgentManager } from "../src/agent/manager.js";
import { createRouter } from "../src/api/router.js";
import * as queries from "../src/db/queries.js";
import { generateToken } from "../src/api/tokens.js";
import { logExcerpt } from "../src/api/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Real HTTP: the MCP client speaks Streamable HTTP to a listening app.
function startApp(): Promise<{ server: Server; port: number }> {
  const manager = new AgentManager(new EventEmitter());
  const app = express();
  app.use(express.json());
  app.use(session({ secret: "s", resave: false, saveUninitialized: false }));
  app.use(createRouter(manager));
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ server, port });
    });
  });
}

async function mintMcpToken(scopes = "mcp,review:create,review:read"): Promise<string> {
  await queries.createUser({ id: "usr_bot", email: "bot@test.co", role: "bot" }).catch(() => {});
  const { token, hash } = generateToken();
  await queries.createApiToken({ user_id: "usr_bot", name: "bot", token_hash: hash, scopes });
  return token;
}

async function connect(port: number, token: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

describe("MCP surface", () => {
  let server: Server;
  let port: number;
  beforeEach(async () => { ({ server, port } = await startApp()); });
  afterEach(() => { server?.close(); });

  it("exposes the review tools to an authenticated MCP client", async () => {
    const client = await connect(port, await mintMcpToken());
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const t of [
      "create_agent", "list_models", "list_agents", "get_agent", "get_agent_events",
      "start_agent", "pause_agent", "resume_agent", "kill_agent", "send_input",
      "list_pending_permissions", "resolve_permission",
      "list_reviewable_changes", "request_review", "run_checks", "deploy_branch", "sync_main", "resize_agent", "get_verdict",
      "list_deploys", "get_deploy_verdict",
      "start_dev_env", "get_dev_env", "sync_dev_env", "stop_dev_env", "handback_change",
      "list_agent_files", "read_agent_file", "list_pipeline_runs", "get_pipeline_run", "attach_pipeline_runs",
    ]) expect(tools.has(t)).toBe(true);
    await client.close();
  });

  it("list_deploys + get_deploy_verdict return the PRE-DEPLOY review (not just code review)", async () => {
    const repo = "https://github.com/o/r.git";
    await queries.insertPipelineRun({ id: "run_dep", repoUrl: repo, ref: "main", phase: "deploy", status: "pending_review" });
    await queries.setPipelineReview("run_dep", "RECOMMENDATION: hold\nASSESSMENT: worker image build is uncertain.", "hold");
    await queries.insertPipelineRun({ id: "run_gt", repoUrl: repo, ref: "main", phase: "test", status: "passed", deployGateRunId: "run_dep" });

    const client = await connect(port, await mintMcpToken());

    const list = await client.callTool({ name: "list_deploys", arguments: {} });
    expect(JSON.stringify(list.content)).toContain("run_dep");
    expect(JSON.stringify(list.content)).toContain("hold");

    // by run_id
    const byId = await client.callTool({ name: "get_deploy_verdict", arguments: { run_id: "run_dep" } });
    const s = JSON.stringify(byId.content);
    expect(s).toContain("hold");
    expect(s).toContain("worker image build is uncertain");
    expect(s).toContain("main_tests"); // includes the gate results
    expect(s).toContain("passed");

    // by repo/ref (finds the in-flight deploy)
    const byRepo = await client.callTool({ name: "get_deploy_verdict", arguments: { repo_url: repo, ref: "main" } });
    expect(JSON.stringify(byRepo.content)).toContain("hold");

    await client.close();
  });

  it("request_review → get_verdict flows through the reviews entity", async () => {
    // an agent with a repo/branch/owner to review
    await queries.createUser({ id: "usr_bot", email: "bot@test.co", role: "bot" }).catch(() => {});
    await queries.insertAgent({
      id: "ag_target", name: "add feature", prompt: "do it", cwd: "/work", state: "completed",
      priority: "medium", permission_mode: "default", sdk_session_id: null, model: "claude-sonnet-5",
      max_turns: null, max_budget_usd: null, error_message: null, supervisor_instructions: "",
      permission_policy: "auto", created_by_user_id: "usr_bot", repo_url: "https://github.com/o/r.git",
      repo_ref: "main", branch: "feat/x", service_account: null, worker_image: null, adopted_ref: null,
    });
    const client = await connect(port, await mintMcpToken());

    // list shows it
    const list = await client.callTool({ name: "list_reviewable_changes", arguments: {} });
    expect(JSON.stringify(list.content)).toContain("ag_target");

    // request_review opens a running review row (the pod itself won't run in-test,
    // but the entity + dispatch orchestration is what we're asserting)
    const req = await client.callTool({ name: "request_review", arguments: { agent_id: "ag_target" } });
    expect(JSON.stringify(req.content)).toContain("running");
    const rows = await queries.getReviewsForAgent("ag_target");
    expect(rows).toHaveLength(1);
    expect(rows[0].requested_by).toBe("usr_bot");

    // get_verdict reflects the open review
    const verdict = await client.callTool({ name: "get_verdict", arguments: { agent_id: "ag_target" } });
    expect(JSON.stringify(verdict.content)).toContain("running");
    await client.close();
  });

  it("files uploaded to a change: list, download over HTTP, and read via MCP (image as image, text as text)", async () => {
    await queries.createUser({ id: "usr_bot", email: "bot@test.co", role: "bot" }).catch(() => {});
    await queries.insertAgent({
      id: "ag_files", name: "local work", prompt: "x", cwd: "/work", state: "pending",
      priority: "medium", permission_mode: "default", sdk_session_id: null, model: "opus",
      max_turns: null, max_budget_usd: null, error_message: null, supervisor_instructions: "",
      permission_policy: "auto", created_by_user_id: "usr_bot", repo_url: "https://github.com/o/r",
      repo_ref: "main", branch: "feat/x", service_account: null, worker_image: null, adopted_ref: null,
    });
    // pg-mem mangles non-UTF-8 bytea (0x89 → U+FFFD); real Postgres doesn't. Keep the
    // bytes ASCII here — binary integrity is checked against real PG on staging.
    const png = Buffer.from("fake-png-bytes-for-pg-mem");
    const shotName = "Screenshot 2026-10-16 at 10.11.12\u202fAM.png"; // macOS's narrow no-break space
    await queries.insertAgentFile({ id: "af_png", agent_id: "ag_files", name: shotName, mime: "image/png", size: png.length, bytes: png });
    await queries.insertAgentFile({ id: "af_txt", agent_id: "ag_files", name: "notes.md", mime: "text/markdown", size: 11, bytes: Buffer.from("# fix this\n") });

    const client = await connect(port, await mintMcpToken("mcp,agent:read"));
    const list = await client.callTool({ name: "list_agent_files", arguments: { agent_id: "ag_files" } });
    expect(JSON.stringify(list.content)).toContain("notes.md");
    const img = await client.callTool({ name: "read_agent_file", arguments: { agent_id: "ag_files", file: "af_png" } });
    expect((img.content as Array<{ type: string; data?: string; mimeType?: string }>)[0]).toMatchObject({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    const txt = await client.callTool({ name: "read_agent_file", arguments: { agent_id: "ag_files", file: "notes.md" } });
    expect(JSON.stringify(txt.content)).toContain("# fix this");
    await client.close();

    // The UI's download link (session-authed): exact bytes, a Unicode-safe filename.
    const agentReq = (await import("supertest")).default.agent(`http://127.0.0.1:${port}`);
    await agentReq.post("/api/auth/register").send({ email: "dl@test.co", password: "password123" }).expect(201);
    const dl = await agentReq.get("/api/agents/ag_files/files/af_png/content").buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => cb(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(Buffer.compare(dl.body as Buffer, png)).toBe(0);
    expect(dl.headers["content-disposition"]).toContain("filename*=UTF-8''Screenshot%202026-10-16%20at%2010.11.12%E2%80%AFAM.png");
    await agentReq.get("/api/agents/ag_files/files/af_nope/content").expect(404);
  });

  it("sync_main is denied without the agent:control scope", async () => {
    const client = await connect(port, await mintMcpToken("mcp,review:read"));
    const res = await client.callTool({ name: "sync_main", arguments: { agent_id: "ag_whatever" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("agent:control");
    await client.close();
  });

  it("sync_main errors clearly when the agent has no repo/branch", async () => {
    await queries.createUser({ id: "usr_bot", email: "bot@test.co", role: "bot" }).catch(() => {});
    await queries.insertAgent({
      id: "ag_norepo", name: "no repo", prompt: "x", cwd: "/work", state: "completed",
      priority: "medium", permission_mode: "default", sdk_session_id: null, model: "claude-sonnet-5",
      max_turns: null, max_budget_usd: null, error_message: null, supervisor_instructions: "",
      permission_policy: "auto", created_by_user_id: "usr_bot", repo_url: null,
      repo_ref: null, branch: null, service_account: null, worker_image: null, adopted_ref: null,
    });
    const client = await connect(port, await mintMcpToken("mcp,agent:control"));
    const res = await client.callTool({ name: "sync_main", arguments: { agent_id: "ag_norepo" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("no repo/branch");
    await client.close();
  });

  it("create_agent creates + starts an agent when the token has agent:create", async () => {
    await queries.setAppSetting("default_repo_url", "https://github.com/o/r.git");
    const client = await connect(port, await mintMcpToken("mcp,agent:create"));
    const res = await client.callTool({
      name: "create_agent",
      arguments: { name: "fix the bug", prompt: "fix it", branch_type: "fix" },
    });
    const txt = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(txt.agent_id).toMatch(/^ag_/);
    const created = await queries.getAgent(txt.agent_id);
    expect(created!.created_by_user_id).toBe("usr_bot"); // runs as the token principal
    expect(created!.repo_url).toBe("https://github.com/o/r.git");
    await client.close();
  });

  it("create_agent is denied without the agent:create scope", async () => {
    const client = await connect(port, await mintMcpToken("mcp,review:read"));
    const res = await client.callTool({ name: "create_agent", arguments: { name: "x", prompt: "y" } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("agent:create");
    await client.close();
  });

  it("rejects a token without the mcp scope", async () => {
    const token = await mintMcpToken("review:read"); // no mcp scope
    await expect(connect(port, token)).rejects.toThrow();
  });

  it("rejects a bogus token", async () => {
    await expect(connect(port, "dbt_bogus")).rejects.toThrow();
  });
  it("list_pipeline_runs + get_pipeline_run read a main run that belongs to no agent, with its sha and failing lines", async () => {
    const repo = "https://github.com/o/r";
    await queries.insertPipelineRun({ id: "run_main_t", repoUrl: repo, ref: "main", phase: "test-api", status: "running" });
    const body = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
    body[9] = "FAIL api/users.test.ts > creates a user";
    body[10] = "AssertionError: expected 500 to be 201";
    await queries.updatePipelineRun("run_main_t", { status: "failed", exit_code: 1, log: body.join("\n"), completed: true });
    await queries.insertPipelineRun({ id: "run_other", repoUrl: "https://github.com/o/other", ref: "main", phase: "test-api", status: "passed" });
    await queries.insertPipelineRun({ id: "run_live", repoUrl: repo, ref: "main", phase: "test", status: "running" });
    await queries.setAppSetting(`main_watch:${repo}`, JSON.stringify({ sha: "abc1234def", status: "red", runIds: ["run_main_t", "run_live"] }));

    const client = await connect(port, await mintMcpToken("mcp,review:read"));

    // any spelling of the repo; filters narrow it
    const list = JSON.parse((await client.callTool({ name: "list_pipeline_runs", arguments: { repo_url: `${repo}.git`, status: "failed" } })).content[0].text);
    expect(list.map((r: { id: string }) => r.id)).toEqual(["run_main_t"]);
    expect(list[0].sha).toBe("abc1234def");
    expect(list[0].has_log).toBe(true);
    const all = JSON.parse((await client.callTool({ name: "list_pipeline_runs", arguments: { repo_url: repo } })).content[0].text);
    expect(all.map((r: { id: string }) => r.id).sort()).toEqual(["run_live", "run_main_t"]);

    // the status link itself works as the run id
    const got = JSON.parse((await client.callTool({ name: "get_pipeline_run", arguments: { run_id: "https://daboss.example/api/pipeline/runs/run_main_t", tail_lines: 50 } })).content[0].text);
    expect(got).toMatchObject({ id: "run_main_t", phase: "test-api", ref: "main", status: "failed", exit_code: 1, sha: "abc1234def" });
    expect(got.log.total_lines).toBe(300);
    expect(got.log.truncated).toBe(true);
    expect(got.log.tail.split("\n")).toHaveLength(50);
    expect(got.log.tail.endsWith("line 300")).toBe(true);
    expect(got.log.failure_lines).toEqual([
      { line: 10, text: "FAIL api/users.test.ts > creates a user" },
      { line: 11, text: "AssertionError: expected 500 to be 201" },
    ]);

    const live = JSON.parse((await client.callTool({ name: "get_pipeline_run", arguments: { run_id: "run_live" } })).content[0].text);
    expect(live.log).toBeNull();
    expect(live.note).toContain("hasn't finished");

    const missing = await client.callTool({ name: "get_pipeline_run", arguments: { run_id: "run_nope" } });
    expect(missing.isError).toBe(true);
    await client.close();
  });

  it("the run tools need review:read", async () => {
    await queries.insertPipelineRun({ id: "run_x", repoUrl: "https://github.com/o/r", ref: "main", phase: "test", status: "passed" });
    const client = await connect(port, await mintMcpToken("mcp,agent:create"));
    for (const [name, args] of [["get_pipeline_run", { run_id: "run_x" }], ["list_pipeline_runs", {}]] as const) {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain("review:read");
    }
    await client.close();
  });

  it("a review:read token may GET one run over REST (the commit status link), and nothing else under /api/pipeline", async () => {
    await queries.insertPipelineRun({ id: "run_rest", repoUrl: "https://github.com/o/r", ref: "main", phase: "test", status: "failed" });
    const auth = { Authorization: `Bearer ${await mintMcpToken("review:read")}` };
    const one = await fetch(`http://127.0.0.1:${port}/api/pipeline/runs/run_rest`, { headers: auth });
    expect(one.status).toBe(200);
    expect((await one.json()).id).toBe("run_rest");
    expect((await fetch(`http://127.0.0.1:${port}/api/pipeline/runs`, { headers: auth })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/api/pipeline/runs/run_rest/approve`, { method: "POST", headers: auth })).status).toBe(403);
    const noScope = { Authorization: `Bearer ${await mintMcpToken("mcp")}` };
    expect((await fetch(`http://127.0.0.1:${port}/api/pipeline/runs/run_rest`, { headers: noScope })).status).toBe(403);
  });

  it("logExcerpt keeps the tail and finds failures before it", () => {
    const e = logExcerpt("ok\nError: boom\nok\nok", 2);
    expect(e).toEqual({ total_lines: 4, tail: "ok\nok", truncated: true, failure_lines: [{ line: 2, text: "Error: boom" }] });
    expect(logExcerpt("a\nb", 200)).toMatchObject({ truncated: false, tail: "a\nb", failure_lines: [] });
  });
});
