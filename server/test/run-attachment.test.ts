import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import session from "express-session";
import type { Server } from "node:http";
import { EventEmitter } from "node:events";
import { AgentManager } from "../src/agent/manager.js";
import { createRouter } from "../src/api/router.js";
import * as queries from "../src/db/queries.js";
import { generateToken } from "../src/api/tokens.js";
import { runLogFileName, runLogFileText } from "../src/pipeline/run-attachment.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// An agent's pod can't reach the da_boss API, so a failed run's log reaches it as an
// attached file (/work/.daboss/uploads), through create_agent attach_runs or attach_pipeline_runs.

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

async function token(scopes: string): Promise<string> {
  await queries.createUser({ id: "usr_bot", email: "bot@test.co", role: "bot" }).catch(() => {});
  const { token, hash } = generateToken();
  await queries.createApiToken({ user_id: "usr_bot", name: "bot", token_hash: hash, scopes });
  return token;
}

async function connect(port: number, t: string): Promise<Client> {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t}` } } }));
  return client;
}

const body = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0].text);
const errText = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;

async function failedRun(id: string, phase = "test-api") {
  await queries.insertPipelineRun({ id, repoUrl: "https://github.com/o/r", ref: "main", phase, status: "running" });
  await queries.updatePipelineRun(id, { status: "failed", exit_code: 1, log: "setup ok\nFAIL users.test.ts\nAssertionError: 500 != 201", completed: true });
}

describe("attaching run logs to agents", () => {
  let server: Server;
  let port: number;
  beforeEach(async () => {
    ({ server, port } = await startApp());
    vi.spyOn(AgentManager.prototype, "startAgent").mockResolvedValue(undefined as never);
    await queries.setAppSetting("default_repo_url", "https://github.com/o/r.git");
  });
  afterEach(() => { server?.close(); vi.restoreAllMocks(); });

  it("the file says what the run was, then holds its whole log", async () => {
    await failedRun("run_a");
    const run = (await queries.getPipelineRun("run_a"))!;
    expect(runLogFileName(run)).toBe("pipeline-run-test-api-run_a.log");
    const text = runLogFileText(run);
    expect(text).toContain("# phase: test-api");
    expect(text).toContain("# status: failed (exit 1)");
    expect(text.endsWith("AssertionError: 500 != 201")).toBe(true);
  });

  it("create_agent attach_runs gives the new agent the log before it starts", async () => {
    await failedRun("run_a");
    const started = vi.mocked(AgentManager.prototype.startAgent);
    const client = await connect(port, await token("mcp,agent:create,review:read"));
    const res = body(await client.callTool({ name: "create_agent", arguments: {
      name: "fix test-api", prompt: "fix the failing gate", branch_type: "fix",
      attach_runs: ["https://daboss.example/api/pipeline/runs/run_a"],
    } }));
    expect(res.attached_files).toEqual(["/work/.daboss/uploads/pipeline-run-test-api-run_a.log"]);
    const files = await queries.listAgentFiles(res.agent_id);
    expect(files.map((f) => f.name)).toEqual(["pipeline-run-test-api-run_a.log"]);
    const f = (await queries.getAgentFile(files[0].id, res.agent_id))!;
    expect(f.mime).toBe("text/plain");
    expect(f.bytes.toString()).toContain("FAIL users.test.ts");
    expect(started).toHaveBeenCalledWith(res.agent_id);
    await client.close();
  });

  it("a bad run creates no agent", async () => {
    await queries.insertPipelineRun({ id: "run_live", repoUrl: "https://github.com/o/r", ref: "main", phase: "test", status: "running" });
    const client = await connect(port, await token("mcp,agent:create,review:read"));
    const before = (await queries.getAllAgents()).length;
    for (const [ids, why] of [[["run_nope"], "No pipeline run 'run_nope'"], [["run_live"], "has no log yet"]] as const) {
      const r = await client.callTool({ name: "create_agent", arguments: { name: "x", prompt: "y", attach_runs: [...ids] } });
      expect(r.isError).toBe(true);
      expect(errText(r)).toContain(why);
      expect(errText(r)).toContain("no agent created");
    }
    expect((await queries.getAllAgents()).length).toBe(before);
    await client.close();
  });

  it("attach_runs needs review:read as well as agent:create", async () => {
    await failedRun("run_a");
    const client = await connect(port, await token("mcp,agent:create"));
    const r = await client.callTool({ name: "create_agent", arguments: { name: "x", prompt: "y", attach_runs: ["run_a"] } });
    expect(r.isError).toBe(true);
    expect(errText(r)).toContain("review:read");
    // without attach_runs, agent:create alone still creates
    expect(body(await client.callTool({ name: "create_agent", arguments: { name: "x", prompt: "y" } })).agent_id).toMatch(/^ag_/);
    await client.close();
  });

  it("attach_pipeline_runs hands an existing agent the logs, once each, and needs agent:control + review:read", async () => {
    await failedRun("run_a");
    await failedRun("run_b", "test-browser");
    const client = await connect(port, await token("mcp,agent:create,agent:control,review:read"));
    const { agent_id } = body(await client.callTool({ name: "create_agent", arguments: { name: "x", prompt: "y" } }));

    const r = body(await client.callTool({ name: "attach_pipeline_runs", arguments: { agent_id, run_ids: ["run_a", "run_b"] } }));
    expect(r.attached_files).toEqual(["/work/.daboss/uploads/pipeline-run-test-api-run_a.log", "/work/.daboss/uploads/pipeline-run-test-browser-run_b.log"]);
    expect(r.note).toContain("resume_agent or send_input");
    // again: no duplicate files
    await client.callTool({ name: "attach_pipeline_runs", arguments: { agent_id, run_ids: ["run_a"] } });
    expect((await queries.listAgentFiles(agent_id)).length).toBe(2);
    const events = await queries.getAgentEvents(agent_id, 50);
    expect(events.filter((e) => e.data.includes("attached the log of")).length).toBe(2);

    expect((await client.callTool({ name: "attach_pipeline_runs", arguments: { agent_id: "ag_nope", run_ids: ["run_a"] } })).isError).toBe(true);
    await client.close();

    const weak = await connect(port, await token("mcp,review:read"));
    const denied = await weak.callTool({ name: "attach_pipeline_runs", arguments: { agent_id, run_ids: ["run_a"] } });
    expect(denied.isError).toBe(true);
    expect(errText(denied)).toContain("agent:control");
    await weak.close();
  });
});
