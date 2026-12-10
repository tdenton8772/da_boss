/**
 * MCP surface — the AGENT-facing way to drive review (the human surface is REST +
 * the button). Remote Streamable HTTP at POST /mcp, authenticated by a Bearer API
 * token carrying the `mcp` scope; the connection acts as that token's principal.
 * Tools sit on the SAME core (dispatchReviewAgent + the reviews entity) as REST.
 * Stateless: each request builds a fresh server bound to the caller's principal.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Request, Response, NextFunction } from "express";
import type { AgentManager } from "../agent/manager.js";
import type { AuthedUser } from "../types/auth.js";
import * as queries from "../db/queries.js";
import { dispatchReviewAgent } from "../pipeline/review-agent.js";
import { deployAgentBranch } from "../pipeline/deploy-agent.js";
import { getDeployApproval, tokenMayDeploy, repoKey } from "../pipeline/approval.js";
import { syncMainIntoBranch } from "../forge/sync-branch.js";
import { runTestPhasesForAgent } from "../pipeline/service.js";
import { watchedShaOfRun } from "../pipeline/main-watch.js";
import { loadAttachableRuns, attachRunLogs, MAX_ATTACHED_RUNS } from "../pipeline/run-attachment.js";
import { resolveBearer } from "./tokens.js";
import { checkAgentModelRequest, getModelCatalog, getModelDefaults, selectableModels, knownEffortLevels } from "../models.js";
import { logger } from "../utils/logger.js";
import {
  startDevEnv, syncDevEnv, stopDevEnv, devEnvLogs, devEnvView, ensureRemoteBranch, DevEnvError,
} from "../dev/dev-env.js";
import { handbackChange } from "../dev/handback.js";
import { resolveAdoptRef, userGitToken, ensureAdoptedPrNumber, AdoptError, type ResolvedAdoptRef } from "../forge/adopt.js";
import type { AgentRecord } from "../types/agent.js";
import { setUserSecret, deleteUserSecretAudited, checkSecretRequirements, SecretError, SECRET_NAME_RE, type SecretRequirements } from "../secrets/vault.js";
import { importSecretKey, SecretImportError, SECRET_IMPORT_LABEL } from "../agent/pod-dispatcher.js";

/** Gate /mcp on a Bearer token with the `mcp` scope. Token-only (no sessions). */
export function requireMcpAuth(req: Request, res: Response, next: NextFunction): void {
  resolveBearer(req)
    .then((user) => {
      if (!user) { res.status(401).json({ error: "MCP requires a Bearer API token" }); return; }
      const scopes = user.scopes ?? [];
      if (!scopes.includes("mcp") && !scopes.includes("*")) {
        res.status(403).json({ error: "This token lacks the 'mcp' scope" });
        return;
      }
      req.user = user;
      next();
    })
    .catch((err) => {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "MCP auth failed");
      res.status(500).json({ error: "Auth error" });
    });
}

const asText = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const asError = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

/** Per-tool scope enforcement. /mcp only requires the 'mcp' scope to connect;
 *  each tool additionally requires its own scope, so a review-only token can't
 *  create agents (and vice versa). Returns an error result, or null if allowed. */
function denyIfMissing(principal: AuthedUser, scope: string): ReturnType<typeof asError> | null {
  const s = principal.scopes ?? [];
  return s.includes(scope) || s.includes("*") ? null : asError(`This token lacks the '${scope}' scope.`);
}

/** The ways one repo's URL is written in run rows (with/without .git or a slash). */
function repoUrlSpellings(url: string): string[] {
  const base = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  return [...new Set([url.trim(), base, `${base}.git`, `${base}/`])];
}

function runSummary(r: queries.PipelineRun) {
  return {
    id: r.id, phase: r.phase, repo_url: r.repo_url, ref: r.git_ref, status: r.status, exit_code: r.exit_code,
    agent_id: r.agent_id, deploy_gate_run_id: r.deploy_gate_run_id,
    created_at: r.created_at, completed_at: r.completed_at,
    duration_seconds: r.completed_at ? Math.round((Date.parse(r.completed_at) - Date.parse(r.created_at)) / 1000) : null,
  };
}

async function cachedSha(cache: Map<string, string | null>, repoUrl: string, runId: string): Promise<string | null> {
  const k = `${repoUrl}\n${runId}`;
  if (!cache.has(k)) cache.set(k, await watchedShaOfRun(repoUrl, runId).catch(() => null));
  return cache.get(k)!;
}

const FAILURE_LINE = /\b(error|errors|fail|failed|failure|failing|panic|exception|traceback|fatal|assert(ion)?error)\b|✗|✘|×/i;
const MAX_FAILURE_LINES = 80;

/** A run log cut to what tells why it failed: its last `tail` lines, and the lines
 *  before that which look like failures (with their line numbers). */
export function logExcerpt(log: string, tail: number): {
  total_lines: number; tail: string; truncated: boolean; failure_lines: Array<{ line: number; text: string }>;
} {
  const lines = log.split("\n");
  const start = Math.max(0, lines.length - tail);
  const failure_lines: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < start && failure_lines.length < MAX_FAILURE_LINES; i++) {
    if (FAILURE_LINE.test(lines[i])) failure_lines.push({ line: i + 1, text: lines[i].slice(0, 500) });
  }
  return { total_lines: lines.length, tail: lines.slice(start).join("\n"), truncated: start > 0, failure_lines };
}

function buildMcpServer(manager: AgentManager, principal: AuthedUser, ip: string | null = null): McpServer {
  const server = new McpServer({ name: "da_boss-review", version: "1.0.0" });
  const devError = (err: unknown) =>
    asError(err instanceof DevEnvError || err instanceof Error ? err.message : (err as { message?: string })?.message || String(err));

  server.registerTool(
    "list_reviewable_changes",
    {
      description:
        "List agents whose change can be reviewed (has a repo + branch, and isn't itself a review). Returns id, name, pr_number, state, and the current recommendation if a review already ran.",
      inputSchema: {},
    },
    async () => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const agents = await queries.getAllAgents();
      const rows = agents
        .filter((a) => a.repo_url && a.branch && !a.review_of_agent_id)
        .map((a) => ({ id: a.id, name: a.name, pr_number: a.pr_number, state: a.state, recommendation: a.recommendation }));
      return asText(rows);
    }
  );

  /** Resolve an adopt reference (branch | PR number | PR URL) as the principal.
   *  Fork PRs are refused: da_boss can't push to the fork, and running its code
   *  through test gates with our creds is exactly the untrusted path. */
  const resolveAdopt = async (repoUrl: string, ref: string): Promise<ResolvedAdoptRef> => {
    const r = await resolveAdoptRef(repoUrl, ref, await userGitToken(principal.userId));
    if (r.fork) throw new AdoptError(400, `${r.adoptedRef} comes from a fork (${r.headRepo || "deleted fork"}) — da_boss can't push to it or run its code through the gates. Use request_review on it read-only, or push the branch to ${repoUrl} first.`);
    return r;
  };
  const adoptFields = (r: ResolvedAdoptRef, baseRef: string | undefined) => ({
    branch: r.branch,
    adopted_ref: r.adoptedRef,
    // A PR targets its own base — land/rebase against that, not the repo default.
    repo_ref: baseRef ?? r.prBase,
  });
  /** Record the adopted PR on the change now (adoption alone only stores adopted_ref). */
  const recordAdoptedPr = async (agent: AgentRecord, r: ResolvedAdoptRef): Promise<AgentRecord> => {
    if (r.prNumber) {
      await queries.setAgentPullRequest(agent.id, r.prUrl || "", r.prNumber);
      return { ...agent, pr_number: r.prNumber, pr_url: r.prUrl || "" };
    }
    const pr = await ensureAdoptedPrNumber(agent).catch(() => null);
    return pr ? { ...agent, pr_number: pr.number, pr_url: pr.url } : agent;
  };

  server.registerTool(
    "create_agent",
    {
      description:
        "Create and START a da_boss agent to do a task (make a change, fix a bug, write a test, etc.). It runs in its own isolated pod on YOUR principal's Claude + git credentials, on its own branch, and da_boss opens a PR when it pushes. " +
        "Pass `adopt` to have the agent work ON an existing branch or open PR instead of cutting a new branch (its commits land on that branch/PR). " +
        "To hand an already-finished branch to da_boss for gates + review WITHOUT an agent run, use adopt_change instead. " +
        "Pass `attach_runs` (pipeline run ids, e.g. the failed gate it should fix) to give the agent those runs' logs: its pod can't reach the da_boss API, so this is how it reads them (as files in /work/.daboss/uploads, named in its first prompt). " +
        "Returns the agent id — track it with list_agents / get_agent. Requires the 'agent:create' scope (and 'review:read' with attach_runs).",
      inputSchema: {
        name: z.string().describe("Short name for the task (used in the branch name when not adopting)"),
        prompt: z.string().describe("The full task instructions for the agent"),
        repo_url: z.string().optional().describe("Git repo URL. Defaults to the server's configured default repo."),
        repo_ref: z.string().optional().describe("Base ref to branch from / land onto (default: main / the default repo ref; an adopted PR defaults to the PR's base)."),
        adopt: z.string().optional().describe("Adopt an existing branch or OPEN PR instead of cutting a new branch: a branch name, a PR number ('17' / '#17'), or a PR URL. Must already be on the remote; fork PRs are refused."),
        branch_type: z.string().optional().describe("feat | fix | chore | docs | refactor | test (default feat). Ignored when adopting."),
        model: z.string().optional().describe("Model id or family alias (e.g. 'opus' = newest Opus). Omit for the server's configured default. See list_models."),
        effort: z.string().optional().describe("Reasoning effort, e.g. low | medium | high | xhigh | max — must be one the model supports (see list_models). Omit for the default."),
        max_budget_usd: z.number().optional().describe("Optional spend cap in USD."),
        size: z.enum(["s", "m", "l", "xl"]).optional().describe("Pod t-shirt size — s/m/l/xl. Omit to let the supervisor assess the task and size it."),
        toolchain: z.string().optional().describe("Toolchain flavor: a build target (stage name) in the repo's .daboss/agent.Dockerfile. Omit for the full default image."),
        attach_runs: z.array(z.string()).max(MAX_ATTACHED_RUNS).optional().describe(`Pipeline run ids (run_…, or the daboss/<phase> status link) whose logs the agent gets as files — up to ${MAX_ATTACHED_RUNS}. Each must have finished.`),
      },
    },
    async (args) => {
      const deny = denyIfMissing(principal, "agent:create")
        ?? (args.attach_runs?.length ? denyIfMissing(principal, "review:read") : null);
      if (deny) return deny;
      const repoUrl = args.repo_url ?? (await queries.getAppSetting("default_repo_url")) ?? undefined;
      if (!repoUrl) return asError("No repo_url given and no default repo configured. Pass repo_url.");
      const modelError = await checkAgentModelRequest(args.model, args.effort);
      if (modelError) return asError(modelError);
      const actorName = principal.email ?? principal.userId;
      let runsToAttach: queries.PipelineRun[] = [];
      try { runsToAttach = args.attach_runs?.length ? await loadAttachableRuns(args.attach_runs) : []; }
      catch (err) { return asError(`Couldn't attach the runs (no agent created): ${err instanceof Error ? err.message : String(err)}`); }
      try {
        const adopted = args.adopt?.trim() ? await resolveAdopt(repoUrl, args.adopt) : null;
        const repoRef = (adopted ? adoptFields(adopted, args.repo_ref).repo_ref : args.repo_ref)
          ?? (await queries.getAppSetting("default_repo_ref")) ?? undefined;
        let agent = await manager.createAgent(
          {
            name: args.name,
            prompt: args.prompt,
            cwd: "/work",
            repo_url: repoUrl,
            repo_ref: repoRef,
            ...(adopted ? { branch: adopted.branch, adopted_ref: adopted.adoptedRef } : { branch_type: args.branch_type ?? "feat" }),
            model: args.model,
            effort: args.effort,
            max_budget_usd: args.max_budget_usd,
            size: args.size,
            toolchain: args.toolchain,
          },
          principal.userId,
          principal.email?.split("@")[0] ?? null
        );
        if (adopted) agent = await recordAdoptedPr(agent, adopted);
        const attached = runsToAttach.length ? await attachRunLogs(agent.id, runsToAttach, actorName) : [];
        await manager.startAgent(agent.id);
        return asText({
          agent_id: agent.id, state: "pending", branch: agent.branch,
          ...(attached.length ? { attached_files: attached.map((n) => `/work/.daboss/uploads/${n}`) } : {}),
          ...(adopted ? { adopted_ref: adopted.adoptedRef, pr_number: agent.pr_number ?? null } : {}),
        });
      } catch (err) {
        return asError(`Couldn't create the agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  );

  server.registerTool(
    "adopt_change",
    {
      description:
        "Hand an EXISTING, already-pushed branch or open PR to da_boss as a change — NO agent run. da_boss records the change, opens/finds its PR, runs the repo's test gates and queues the review agent; from there it lands and deploys like any agent's change (poll get_verdict, then merge/deploy as usual). " +
        "Use this for work finished outside da_boss (e.g. in a local Claude session) that only needs gates + review + the deploy gate. If a da_boss change already owns that branch, it is handed back instead of duplicated. " +
        "To have an agent keep working on the branch, use create_agent with `adopt`. Requires 'agent:create' and 'review:create'.",
      inputSchema: {
        ref: z.string().describe("The branch name, PR number ('17' / '#17'), or PR URL to adopt. Must already be pushed; fork PRs are refused."),
        repo_url: z.string().optional().describe("Git repo URL. Defaults to the server's configured default repo."),
        name: z.string().optional().describe("Name for the change (default: the PR title or branch)."),
        base_ref: z.string().optional().describe("Branch it lands onto (default: the PR's base, else main)."),
      },
    },
    async (args) => {
      const deny = denyIfMissing(principal, "agent:create") ?? denyIfMissing(principal, "review:create"); if (deny) return deny;
      const repoUrl = args.repo_url ?? (await queries.getAppSetting("default_repo_url")) ?? undefined;
      if (!repoUrl) return asError("No repo_url given and no default repo configured. Pass repo_url.");
      try {
        const adopted = await resolveAdopt(repoUrl, args.ref);
        const existingId = await queries.getChangeAgentIdByBranch(repoUrl, adopted.branch);
        let agent = existingId ? await queries.getAgent(existingId) : undefined;
        const reused = !!agent;
        if (agent && ["running", "queued", "waiting_permission", "waiting_input"].includes(agent.state)) {
          return asError(`Change ${agent.id} already owns '${adopted.branch}' and its agent is ${agent.state} — wait for it to stop (or pause it) before handing the branch back.`);
        }
        if (!agent) {
          const fields = adoptFields(adopted, args.base_ref?.trim() || undefined);
          agent = await manager.createAgent(
            {
              name: args.name?.trim() || adopted.prTitle || adopted.branch.split("/").pop()!,
              prompt: `(adopted ${adopted.adoptedRef} — work done outside da_boss, handed over for gates + review; no agent run)`,
              cwd: "/work",
              repo_url: repoUrl,
              repo_ref: fields.repo_ref ?? (await queries.getAppSetting("default_repo_ref")) ?? undefined,
              branch: fields.branch,
              adopted_ref: fields.adopted_ref,
            },
            principal.userId,
            principal.email?.split("@")[0] ?? null
          );
          agent = await recordAdoptedPr(agent, adopted);
          await queries.insertAgentEvent(agent.id, "message", { role: "system", content: `📥 **${principal.email ?? "MCP"}** adopted ${adopted.adoptedRef} as a change (no agent run) — handing it to the gates + review.` });
        }
        const result = await handbackChange(manager, agent, { userId: principal.userId, label: principal.email ?? "MCP" });
        return asText({ agent_id: agent.id, branch: agent.branch, adopted_ref: adopted.adoptedRef, reused_existing_change: reused, ...result });
      } catch (err) { return devError(err); }
    }
  );

  server.registerTool(
    "get_agent",
    {
      description: "Get an agent's current state, PR number, and review recommendation. Use to track an agent created with create_agent.",
      inputSchema: { agent_id: z.string() },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const a = await queries.getAgent(agent_id);
      if (!a) return asError(`No agent ${agent_id}`);
      return asText({ id: a.id, name: a.name, state: a.state, pr_number: a.pr_number, branch: a.branch, recommendation: a.recommendation });
    }
  );

  server.registerTool(
    "request_review",
    {
      description:
        "Queue a READ-ONLY review of an agent's change. The review runs asynchronously in its own pod; its verdict lands later — poll get_verdict. Returns the review id + review agent id.",
      inputSchema: { agent_id: z.string().describe("The id of the agent whose change to review") },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "review:create"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      if (await queries.hasActiveReviewAgent(agent.id)) return asError("A review is already in progress for this change.");
      const reviewAgentId = await dispatchReviewAgent(manager, agent, principal.userId);
      if (!reviewAgentId) return asError("Couldn't queue a review — the agent has no repo/branch/owner.");
      const review = await queries.getReviewByReviewAgent(reviewAgentId);
      return asText({ review_id: review?.id ?? null, review_agent_id: reviewAgentId, status: "running" });
    }
  );

  server.registerTool(
    "deploy_branch",
    {
      description:
        "Deploy an agent's CURRENT branch to staging WITHOUT merging — bypasses the main-only gate so a human can see the build before the PR merges. Ships the branch to the SHARED staging env (replacing what's there until main is redeployed). Returns the deploy run id + the deploy-manager agent id (poll get_agent_events on it to watch progress). Requires the repo to define an agent-managed `deploy` phase. Refused on a repo whose deploy approval (set by a da_boss admin) is 'required' (the default), or whose deploy phase has gate: human: those need a person's click. A token minted with deploy repos may deploy only to those.",
      inputSchema: { agent_id: z.string().describe("The agent whose branch to deploy to staging") },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      if (agent.repo_url && !tokenMayDeploy(principal.deployRepos, agent.repo_url)) {
        return asError(`This token may not start deploys on ${agent.repo_url}: it is limited to ${principal.deployRepos!.length ? principal.deployRepos!.join(", ") : "no repos"}. Mint a token with the repo in its deploy repos.`);
      }
      try {
        // No approvedBy: a token is not a person, so a deploy that needs one is refused.
        const { runId, agentId } = await deployAgentBranch(manager, agent);
        if (agentId) await queries.insertAgentEvent(agent_id, "message", { role: "system", content: `🌿 Deploying this branch to staging (bypassing main) — [watch it](/agent/${agentId}).` }).catch(() => {});
        return asText({ run_id: runId, deploy_agent_id: agentId ?? null, note: "Branch deploying to staging; watch the deploy agent for progress." });
      } catch (err) {
        const e = err as { status?: number; message?: string };
        return asError(e.message || String(err));
      }
    }
  );

  server.registerTool(
    "resize_agent",
    {
      description:
        "Change an agent's pod t-shirt size (s|m|l|xl). Applies on its NEXT resume/dispatch, so the agent must be paused/completed (not actively running or queued). Use when a task OOM-killed its pod or needs more CPU/memory (e.g. a large compile).",
      inputSchema: {
        agent_id: z.string().describe("The agent to resize"),
        size: z.enum(["s", "m", "l", "xl"]).describe("New pod size"),
      },
    },
    async ({ agent_id, size }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      if (agent.state === "running" || agent.state === "queued") return asError("Pause the agent before resizing — the new size applies to the next pod.");
      await queries.setAgentSize(agent.id, size);
      await queries.insertAgentEvent(agent.id, "message", { role: "system", content: `📐 Resized to **${size.toUpperCase()}** — applies on next resume/dispatch.` }).catch(() => {});
      return asText({ ok: true, size, note: "Resized; resume the agent to dispatch a pod at the new size." });
    }
  );

  server.registerTool(
    "sync_main",
    {
      description:
        "Bring the base branch (main) INTO an agent's feature branch — for a branch cut from an older main that has since diverged. If the branch is a clean fast-merge and has a PR, GitHub merges base→head server-side (a merge commit, not a rebase) and the agent picks it up on its next resume. If it conflicts (or has no PR yet), the agent is dispatched to merge origin/<base> locally, resolve conflicts with its knowledge of the code, and stop — da_boss then pushes the branch. Returns {clean:true} for the server-side merge or {dispatched:true} when the agent is resolving.",
      inputSchema: { agent_id: z.string().describe("The agent whose branch to merge the base branch into") },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      try {
        const { clean, baseRef } = await syncMainIntoBranch(manager, agent);
        if (clean) {
          await queries.insertAgentEvent(agent.id, "message", { role: "system", content: `⬇️ Merged the latest \`${baseRef}\` into \`${agent.branch}\` (clean, server-side). Resume the agent to pick it up.` });
          return asText({ clean: true, note: `${baseRef} merged into ${agent.branch} server-side; resume the agent to pick up the updated branch.` });
        }
        await queries.insertAgentEvent(agent.id, "message", { role: "system", content: `⬇️ Merging \`${baseRef}\` into \`${agent.branch}\`${agent.pr_number ? " (conflicts) —" : " —"} the agent is resolving now; da_boss pushes when it finishes.` });
        return asText({ dispatched: true, note: `Agent is merging ${baseRef} into ${agent.branch} and resolving conflicts; da_boss pushes the branch when it stops.` });
      } catch (err) {
        const e = err as { status?: number; message?: string };
        return asError(e.message || String(err));
      }
    }
  );

  server.registerTool(
    "run_checks",
    {
      description:
        "Re-run the repo's pipeline gates (ALL test phases) on an agent's CURRENT branch WITHOUT merging — use after you pushed a fix to re-validate. Runs asynchronously; when the gates finish the PR is re-gated (comment + marked ready on green). It does NOT auto-dispatch a review — call request_review separately when you want the deep review. Returns the runs started (or an error if the repo declares no test phase).",
      inputSchema: { agent_id: z.string().describe("The agent whose current branch to re-check") },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "review:create"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      try {
        const runs = await runTestPhasesForAgent(agent);
        return asText({ runs, note: "Gates re-running on the current branch; the PR re-gates and a fresh review dispatches when they finish." });
      } catch (err) {
        const e = err as { status?: number; message?: string };
        return asError(e.message || String(err));
      }
    }
  );

  // ── Dev environments: work on a change locally, hand it back ──────
  const actor = { userId: principal.userId, email: principal.email, name: principal.name };

  server.registerTool(
    "start_dev_env",
    {
      description:
        "Start a DEV ENVIRONMENT for a change so you can work on it locally: a pod (declared by the repo's .daboss/dev.yaml) running the change's branch. " +
        "Pass agent_id for an existing change, OR repo_url (+ branch to adopt an existing branch, or name to cut a new one) to create a local-work change with no agent run. " +
        "Returns immediately while the pod provisions — poll get_dev_env until status is 'ready'; it returns the port-forward command for the human and how to sync code in. Requires 'agent:create'.",
      inputSchema: {
        agent_id: z.string().optional().describe("Existing change to develop."),
        repo_url: z.string().optional().describe("Repo for a NEW local-work change (when no agent_id)."),
        branch: z.string().optional().describe("Existing branch to adopt (with repo_url). Omit to cut a new branch from base_ref."),
        name: z.string().optional().describe("Short name for a new change (used in a new branch's name)."),
        base_ref: z.string().optional().describe("Base branch for a new change (default main)."),
      },
    },
    async (args) => {
      const deny = denyIfMissing(principal, "agent:create"); if (deny) return deny;
      try {
        let agent = args.agent_id ? await queries.getAgent(args.agent_id) : undefined;
        if (args.agent_id && !agent) return asError(`No agent ${args.agent_id}`);
        if (!agent) {
          if (!args.repo_url) return asError("Pass agent_id, or repo_url for a new change.");
          const branch = args.branch?.trim();
          agent = await manager.createAgent(
            {
              name: args.name?.trim() || (branch ? branch.split("/").pop()! : "local work"),
              prompt: "(local work — developed against a dev environment, no agent run)",
              cwd: "/work",
              repo_url: args.repo_url,
              repo_ref: args.base_ref,
              ...(branch ? { branch, adopted_ref: branch } : { branch_type: "feat" }),
            },
            principal.userId,
            principal.email?.split("@")[0] ?? null
          );
          await queries.insertAgentEvent(agent.id, "message", { role: "system", content: `💻 **${principal.email ?? "someone"}** is working on this change locally (dev environment, via MCP).` });
        }
        await ensureRemoteBranch(agent, principal.userId);
        const env = await startDevEnv(agent, actor);
        return asText({ agent_id: agent.id, ...(await devEnvView(env, agent)) });
      } catch (err) { return devError(err); }
    }
  );

  server.registerTool(
    "get_dev_env",
    {
      description: "A change's dev environment: status (starting/ready/failed/stopped), progress detail, expiry, the exact port-forward command for the human, commands to copy local files into the pod, and optionally the app's recent log. Requires 'agent:read'.",
      inputSchema: { agent_id: z.string(), logs: z.boolean().optional().describe("Include the last ~100 lines of the app's log.") },
    },
    async ({ agent_id, logs }) => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      const env = await queries.getLiveDevEnvForAgent(agent_id);
      if (!env) return asText({ status: "none", note: "No dev environment — call start_dev_env." });
      const view = await devEnvView(env, agent);
      const log = logs && env.status === "ready" ? await devEnvLogs(env, 100).catch((e) => `(log unavailable: ${e instanceof Error ? e.message : e})`) : undefined;
      return asText({ ...view, ...(log !== undefined ? { log } : {}) });
    }
  );

  server.registerTool(
    "sync_dev_env",
    {
      description: "After you commit + push to the change's branch, pull those commits into the dev pod and run the repo's sync steps (the app reloads). Also extends the env's lifetime. For uncommitted iteration, use the copy commands from get_dev_env instead. Requires 'agent:control'.",
      inputSchema: { agent_id: z.string() },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const env = await queries.getLiveDevEnvForAgent(agent_id);
      if (!env) return asError("No dev environment for this change.");
      try { return asText(await syncDevEnv(env, principal.userId)); } catch (err) { return devError(err); }
    }
  );

  server.registerTool(
    "stop_dev_env",
    {
      description: "Tear down a change's dev environment (deletes its pod). Do this when the human is done with it — envs also expire on their own. Requires 'agent:control'.",
      inputSchema: { agent_id: z.string() },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const env = await queries.getLiveDevEnvForAgent(agent_id);
      if (!env) return asText({ stopped: false, note: "No live dev environment." });
      try {
        await stopDevEnv(env, `stopped by ${principal.email ?? "MCP"}`);
        return asText({ stopped: true });
      } catch (err) { return devError(err); }
    }
  );

  server.registerTool(
    "handback_change",
    {
      description: "Hand a locally-developed change back to da_boss: push everything to the branch FIRST, then call this. da_boss opens/updates the PR, runs the repo's test gates and queues the review agent (poll get_verdict). The dev environment keeps running until stopped or expired. Requires 'review:create'.",
      inputSchema: { agent_id: z.string() },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "review:create"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent ${agent_id}`);
      try {
        return asText(await handbackChange(manager, agent, { userId: principal.userId, label: principal.email ?? "MCP" }));
      } catch (err) { return devError(err); }
    }
  );

  server.registerTool(
    "attach_pipeline_runs",
    {
      description:
        "Give an existing agent the logs of pipeline runs (e.g. the failed gate it is fixing) as files in its /work/.daboss/uploads — its pod can't reach the da_boss API, so this is how it reads a run's log. " +
        "The agent gets them, named in its prompt, on its next turn: a running agent after its current turn, a stopped one when resumed or sent input. " +
        `Up to ${MAX_ATTACHED_RUNS} runs; each must have finished. Requires 'agent:control' and 'review:read'.`,
      inputSchema: {
        agent_id: z.string(),
        run_ids: z.array(z.string()).min(1).max(MAX_ATTACHED_RUNS).describe("Run ids (run_…) or daboss/<phase> status links"),
      },
    },
    async ({ agent_id, run_ids }) => {
      const deny = denyIfMissing(principal, "agent:control") ?? denyIfMissing(principal, "review:read"); if (deny) return deny;
      const agent = await queries.getAgent(agent_id);
      if (!agent) return asError(`No agent '${agent_id}'.`);
      try {
        const names = await attachRunLogs(agent.id, await loadAttachableRuns(run_ids), principal.email ?? principal.userId);
        return asText({ agent_id: agent.id, state: agent.state, attached_files: names.map((n) => `/work/.daboss/uploads/${n}`),
          note: ["running", "waiting_permission", "waiting_input"].includes(agent.state) ? "The agent gets them on its next turn." : "The agent gets them when it next runs (resume_agent or send_input)." });
      } catch (err) {
        return asError(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // ── Files attached to a change (the UI's uploads) ──────────────────
  server.registerTool(
    "list_agent_files",
    {
      description: "List the files (screenshots, docs) a human uploaded to a change: id, name, type, size. Read one with read_agent_file. Requires 'agent:read'.",
      inputSchema: { agent_id: z.string() },
    },
    async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      return asText((await queries.listAgentFiles(agent_id)).map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size })));
    }
  );

  server.registerTool(
    "read_agent_file",
    {
      description: "Read a file uploaded to a change, by id or name (see list_agent_files). Images come back as images you can see; text as text; anything else as base64. Requires 'agent:read'.",
      inputSchema: { agent_id: z.string(), file: z.string().describe("The file's id or exact name") },
    },
    async ({ agent_id, file }) => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const meta = (await queries.listAgentFiles(agent_id)).find((f) => f.id === file || f.name === file);
      if (!meta) return asError(`No file '${file}' on ${agent_id}.`);
      const f = (await queries.getAgentFile(meta.id, agent_id))!;
      if (f.size > 10 * 1024 * 1024) return asError(`${f.name} is ${Math.round(f.size / 1048576)} MB — too big to return here; download it from the change's page.`);
      const mime = f.mime || "application/octet-stream";
      if (mime.startsWith("image/")) {
        return { content: [{ type: "image" as const, data: f.bytes.toString("base64"), mimeType: mime }, { type: "text" as const, text: f.name }] };
      }
      const looksText = /^text\/|json|xml|yaml|csv|javascript|markdown/.test(mime) || !f.bytes.subarray(0, 8000).includes(0);
      if (looksText) return asText(`--- ${f.name} ---\n${f.bytes.toString("utf8")}`);
      return {
        content: [{
          type: "resource" as const,
          resource: { uri: `daboss://agents/${agent_id}/files/${f.id}`, mimeType: mime, blob: f.bytes.toString("base64") },
        }],
      };
    }
  );

  // ── Agent lifecycle + monitoring (parity with the UI) ──────────────
  server.registerTool(
    "list_models",
    { description: "List the models agents can run on (ids and family aliases, with the concrete model each alias resolves to), the effort levels each supports, and the server's default model + effort per role.", inputSchema: {} },
    async () => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const catalog = await getModelCatalog();
      return asText({
        source: catalog.source,
        models: selectableModels(catalog).map((m) => ({
          model: m.value, resolves_to: m.resolvedModel ?? m.value, name: m.displayName, effort_levels: m.supportedEffortLevels ?? [],
        })),
        effort_levels: knownEffortLevels(catalog),
        defaults: await getModelDefaults(),
      });
    }
  );

  server.registerTool(
    "list_agents",
    { description: "List all agents with their state, PR number, and review recommendation.", inputSchema: {} },
    async () => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const rows = (await queries.getAllAgents()).map((a) => ({
        id: a.id, name: a.name, state: a.state, pr_number: a.pr_number, recommendation: a.recommendation,
        review_of: a.review_of_agent_id, repo_url: a.repo_url,
      }));
      return asText(rows);
    }
  );

  server.registerTool(
    "get_agent_events",
    {
      description: "Read an agent's recent trace — its messages, tool calls, and system events (newest first). Use to watch what an agent is doing or read a review's reasoning.",
      inputSchema: { agent_id: z.string(), limit: z.number().optional().describe("max events (default 40)") },
    },
    async ({ agent_id, limit }) => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const events = await queries.getAgentEvents(agent_id, Math.min(limit ?? 40, 200));
      const out = events.map((e) => {
        let d: unknown = e.data;
        try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch { /* keep raw */ }
        return { type: e.type, at: e.created_at, data: d };
      });
      return asText(out);
    }
  );

  const control = (
    name: string,
    description: string,
    run: (agentId: string) => Promise<unknown>
  ) =>
    server.registerTool(name, { description, inputSchema: { agent_id: z.string() } }, async ({ agent_id }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      if (!(await queries.getAgent(agent_id))) return asError(`No agent ${agent_id}`);
      try { await run(agent_id); return asText({ ok: true, agent_id }); }
      catch (err) { return asError(err instanceof Error ? err.message : String(err)); }
    });

  control("start_agent", "Start (or restart) a pending/stopped agent.", (id) => manager.startAgent(id));
  control("pause_agent", "Pause a running agent (interrupt it without losing its work).", (id) => manager.pauseAgent(id));
  control("resume_agent", "Resume a paused agent.", (id) => manager.resumeAgent(id));
  control("kill_agent", "Kill an agent — terminates its pod. Not reversible for that run.", (id) => manager.killAgent(id));

  server.registerTool(
    "send_input",
    {
      description: "Send a message to a running agent (steer it, answer a question, give more instructions).",
      inputSchema: { agent_id: z.string(), message: z.string() },
    },
    async ({ agent_id, message }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      if (!(await queries.getAgent(agent_id))) return asError(`No agent ${agent_id}`);
      try { await manager.sendInput(agent_id, message); return asText({ ok: true }); }
      catch (err) { return asError(err instanceof Error ? err.message : String(err)); }
    }
  );

  server.registerTool(
    "list_pending_permissions",
    { description: "List tool-call permission requests awaiting a human/agent decision (agent, tool, and what it wants to do).", inputSchema: {} },
    async () => {
      const deny = denyIfMissing(principal, "agent:read"); if (deny) return deny;
      const rows = (await queries.getPendingPermissions()).map((p) => ({ id: p.id, agent_id: p.agent_id, tool: p.tool_name, input: p.tool_input }));
      return asText(rows);
    }
  );

  server.registerTool(
    "resolve_permission",
    {
      description: "Approve or deny a pending tool-call permission request (from list_pending_permissions).",
      inputSchema: { permission_id: z.number(), decision: z.enum(["approve", "deny"]), answer: z.string().optional() },
    },
    async ({ permission_id, decision, answer }) => {
      const deny = denyIfMissing(principal, "agent:control"); if (deny) return deny;
      const ok = await manager.resolvePermission(permission_id, decision === "approve" ? "approved" : "denied", answer, principal.userId);
      return ok ? asText({ ok: true }) : asError("Permission request not found or already resolved.");
    }
  );

  server.registerTool(
    "get_verdict",
    {
      description:
        "Get the CODE-REVIEW verdict for an agent's change (from request_review). status is running|done|error; recommendation is merge|fix|hold; rationale is the reviewer's assessment once available. For the PRE-DEPLOY review of a deploy, use get_deploy_verdict instead.",
      inputSchema: { agent_id: z.string().describe("The reviewed agent's id") },
    },
    async ({ agent_id }) => {
      const reviews = await queries.getReviewsForAgent(agent_id);
      if (!reviews.length) return asText("No review found for this agent. Call request_review first.");
      const r = reviews[0];
      return asText({ status: r.status, recommendation: r.recommendation, rationale: r.rationale, review_agent_id: r.review_agent_id, requested_by: r.requested_by });
    }
  );

  server.registerTool(
    "get_deploy_policy",
    {
      description:
        "What a repo may do without a person, as a da_boss admin set it (never the repo's own file): deploy_approval 'required' (the default for every repo: every phase but its tests waits for a person's approval, on_push phases don't run, and no token can start a deploy) or 'not_required' (a phase's own gate: decides, on_push phases run when main moves). Also whether THIS token may start deploys on the repo. Read-only: only an admin in the da_boss UI changes it.",
      inputSchema: { repo_url: z.string().describe("The repository URL") },
    },
    async ({ repo_url }) => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const approval = await getDeployApproval(repo_url);
      return asText({
        repo: repoKey(repo_url), deploy_approval: approval,
        this_token_may_deploy: approval === "not_required" && tokenMayDeploy(principal.deployRepos, repo_url),
        token_deploy_repos: principal.deployRepos ?? "not limited",
      });
    }
  );

  server.registerTool(
    "list_deploys",
    {
      description:
        "List deploys awaiting a human decision (the deploy review has run → pending_approval). Returns each deploy run's id, repo, ref, the pre-deploy review recommendation (approve|hold|reject) and a snippet of its assessment. Use get_deploy_verdict for the full review + the main-test results.",
      inputSchema: {},
    },
    async () => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const deploys = await queries.getReviewQueueDeploys();
      return asText(deploys.map((d) => ({
        run_id: d.id, repo_url: d.repo_url, git_ref: d.git_ref, status: d.status,
        recommendation: d.recommendation, assessment: (d.review || "").slice(0, 400), owner_email: d.owner_email,
      })));
    }
  );

  server.registerTool(
    "get_deploy_verdict",
    {
      description:
        "Get the PRE-DEPLOY review verdict for a deploy. Give run_id (from list_deploys) OR repo_url (+ ref, default main) to find the in-flight deploy. Returns status (pending_review = tests still running on main, pending_approval = reviewed & awaiting a human, passed/failed = done), recommendation (approve|hold|reject), the full review, and the main-test gate results.",
      inputSchema: {
        run_id: z.string().optional().describe("The deploy run id (from list_deploys)"),
        repo_url: z.string().optional().describe("Repo URL — used with ref to find the in-flight deploy if run_id is omitted"),
        ref: z.string().optional().describe("Git ref (default 'main'), used with repo_url"),
      },
    },
    async ({ run_id, repo_url, ref }) => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const run = run_id
        ? await queries.getPipelineRun(run_id)
        : repo_url ? await queries.getActiveDeployRun(repo_url, ref || "main") : undefined;
      if (!run) return asError(run_id ? "No deploy run with that id." : repo_url ? "No in-flight deploy for that repo/ref." : "Provide run_id, or repo_url (+ ref).");
      if (run.phase !== "deploy") return asError(`Run ${run.id} is a '${run.phase}' run, not a deploy. Use get_verdict for code reviews.`);
      const gate = await queries.getDeployGateTests(run.id);
      return asText({
        run_id: run.id, repo_url: run.repo_url, git_ref: run.git_ref, status: run.status,
        recommendation: run.recommendation, review: run.review,
        main_tests: gate.map((t) => ({ phase: t.phase, status: t.status, exit_code: t.exit_code })),
      });
    }
  );

  // ── Secrets vault: names, never values ─────────────────────────────────
  // The caller's own vault (secrets are per user; a pipeline run reads the vault of
  // the user it runs as). secrets:read lists names and checks `requires:`;
  // secrets:write sets and deletes. Every set/delete is in the audit log (who, which
  // name, where the value came from), never the value.
  const secretError = (err: unknown) =>
    asError(err instanceof SecretError || err instanceof SecretImportError || err instanceof AdoptError || err instanceof Error
      ? err.message : (err as { message?: string })?.message || String(err));
  /** At most this many repos are scanned for `requires:` when list_secrets is given none. */
  const SECRET_SCAN_REPOS = 20;

  server.registerTool(
    "list_secrets",
    {
      description:
        "List the NAMES of your vault secrets (never values) with when each was first set (null = before that was recorded), last set, and its source ('value' or 'k8s:<secret>/<key>'), plus required_by: the pipeline phases whose `requires:` name it. " +
        "required_by covers repo_url (at ref, default main) when given, else the repos da_boss watches (up to 20; ones your git credential can't read are skipped). Also lists required names you don't have (missing). Requires the 'secrets:read' scope.",
      inputSchema: {
        repo_url: z.string().optional().describe("Only check this repo's pipeline file for required_by"),
        ref: z.string().optional().describe("Ref of the pipeline file to read (default main)"),
      },
    },
    async ({ repo_url, ref }) => {
      const deny = denyIfMissing(principal, "secrets:read"); if (deny) return deny;
      try {
        const secrets = await queries.listUserSecrets(principal.userId);
        const checks: SecretRequirements[] = [];
        const skipped: string[] = [];
        if (repo_url) {
          checks.push(await checkSecretRequirements(principal.userId, repo_url, ref, await userGitToken(principal.userId)));
        } else {
          const token = await userGitToken(principal.userId).catch(() => null);
          const repos = token ? (await queries.getWatchedRepos([])).slice(0, SECRET_SCAN_REPOS) : [];
          for (const r of repos) {
            try { checks.push(await checkSecretRequirements(principal.userId, r.repo_url, ref, token!)); }
            catch { skipped.push(r.repo_url); }
          }
        }
        const requiredBy = (name: string) => checks.flatMap((c) =>
          c.phases.filter((p) => p.requires.includes(name)).map((p) => ({ repo_url: c.repo_url, ref: c.ref, phase: p.phase })));
        return asText({
          secrets: secrets.map((s) => ({ name: s.name, created_at: s.created_at, updated_at: s.updated_at, source: s.source, required_by: requiredBy(s.name) })),
          missing: checks.flatMap((c) => c.missing.map((name) => ({ name, repo_url: c.repo_url, ref: c.ref, phases: c.phases.filter((p) => p.missing.includes(name)).map((p) => p.phase) }))),
          ...(skipped.length ? { repos_skipped: skipped } : {}),
        });
      } catch (err) { return secretError(err); }
    }
  );

  server.registerTool(
    "check_pipeline_secrets",
    {
      description:
        "For a repo's .daboss/pipeline.yaml at ref (default main): each phase's `requires:` and which of those secrets your vault lacks, whose vault main-watch's runs of this repo read (main_watch_runs_as), and how a missing secret behaves. " +
        "A phase whose required secret is missing does not start: its launch fails with \"Missing required secret '<name>'\" before any run or pod is created. Names only, never values. Requires the 'secrets:read' scope.",
      inputSchema: {
        repo_url: z.string().describe("Repository URL"),
        ref: z.string().optional().describe("Ref of the pipeline file to check (default main, the ref secrets are granted from)"),
      },
    },
    async ({ repo_url, ref }) => {
      const deny = denyIfMissing(principal, "secrets:read"); if (deny) return deny;
      try {
        return asText(await checkSecretRequirements(principal.userId, repo_url, ref, await userGitToken(principal.userId)));
      } catch (err) { return secretError(err); }
    }
  );

  server.registerTool(
    "set_secret",
    {
      description:
        "Create or replace a secret in your vault (pipelines read it through `requires:`, as env var <NAME>). Give exactly one source: " +
        `from_k8s_secret {secret, key} reads one key of a Kubernetes Secret in da_boss's namespace, so the value never passes through this conversation (the Secret must be labelled ${SECRET_IMPORT_LABEL}=allow, and da_boss needs RBAC 'get' on it) — prefer this; ` +
        "or value, the plaintext (it passes through the caller's context). The value is never returned or logged; the set is audited (who, name, source). Requires the 'secrets:write' scope.",
      inputSchema: {
        name: z.string().describe("Secret name: 1-64 of letters, digits, '.', '_' and '-'"),
        from_k8s_secret: z.object({
          secret: z.string().describe("Kubernetes Secret name in da_boss's namespace"),
          key: z.string().describe("Key within that Secret"),
        }).optional(),
        value: z.string().optional().describe("The plaintext value (prefer from_k8s_secret)"),
      },
    },
    async ({ name, from_k8s_secret, value }) => {
      const deny = denyIfMissing(principal, "secrets:write"); if (deny) return deny;
      if ((from_k8s_secret ? 1 : 0) + (value !== undefined ? 1 : 0) !== 1) return asError("Give exactly one of from_k8s_secret or value.");
      if (!SECRET_NAME_RE.test(name)) return asError("Invalid secret name: use 1-64 of letters, digits, '.', '_' and '-'.");
      try {
        const v = from_k8s_secret ? await importSecretKey(from_k8s_secret.secret, from_k8s_secret.key) : value!;
        const source = from_k8s_secret ? `k8s:${from_k8s_secret.secret}/${from_k8s_secret.key}` : "value";
        const { replaced } = await setUserSecret(principal.userId, name, v, source, ip);
        return asText({ name, source, replaced });
      } catch (err) { return secretError(err); }
    }
  );

  server.registerTool(
    "delete_secret",
    {
      description: "Delete a secret from your vault (audited). A phase that requires it will then fail to start. Requires the 'secrets:write' scope.",
      inputSchema: { name: z.string().describe("Secret name") },
    },
    async ({ name }) => {
      const deny = denyIfMissing(principal, "secrets:write"); if (deny) return deny;
      const deleted = await deleteUserSecretAudited(principal.userId, name, ip);
      return deleted ? asText({ name, deleted: true }) : asError(`You have no secret '${name}'.`);
    }
  );

  server.registerTool(
    "list_pipeline_runs",
    {
      description:
        "List pipeline runs (tests, deploys, scheduled phases), newest first — including runs main-watch starts when main moves, which belong to no agent. " +
        "Filter by repo_url, ref (e.g. 'main' or a branch), phase, status (pending|running|passed|failed|error|aborted|pending_review|pending_approval|rejected) or agent_id. " +
        "Each entry has id, phase, ref, status, exit_code, timings and, for the runs main-watch still tracks, the commit sha. Read one with get_pipeline_run. Requires 'review:read'.",
      inputSchema: {
        repo_url: z.string().optional().describe("Repo URL (any spelling: with or without .git)"),
        ref: z.string().optional().describe("Git ref the run was for, e.g. 'main' or a branch name"),
        phase: z.string().optional().describe("Phase name, e.g. 'test' or 'deploy'"),
        status: z.string().optional().describe("Run status"),
        agent_id: z.string().optional().describe("Only runs of this agent's change"),
        limit: z.number().int().min(1).max(200).optional().describe("Max runs (default 20)"),
      },
    },
    async ({ repo_url, ref, phase, status, agent_id, limit }) => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const runs = await queries.findPipelineRuns({
        repoUrls: repo_url ? repoUrlSpellings(repo_url) : undefined, ref, phase, status, agentId: agent_id, limit: limit ?? 20,
      });
      const shas = new Map<string, string | null>();
      return asText(await Promise.all(runs.map(async (r) => ({
        ...runSummary(r),
        sha: r.repo_url && !r.agent_id ? await cachedSha(shas, r.repo_url, r.id) : null,
        has_log: !!r.log,
      }))));
    }
  );

  server.registerTool(
    "get_pipeline_run",
    {
      description:
        "Read one pipeline run: phase, repo, ref, the commit sha (while main-watch still tracks it), status, exit code, timings, and its log — " +
        "the last `tail_lines` lines plus the lines that look like failures (error/fail/panic…) from anywhere in it. " +
        "Use it to see why a gate failed, e.g. the run a daboss/<phase> commit status links to (/api/pipeline/runs/<id>). " +
        "The log is recorded when the run finishes; a run still going has none yet. Requires 'review:read'.",
      inputSchema: {
        run_id: z.string().describe("The run id (run_…), e.g. from list_pipeline_runs or a commit status link"),
        tail_lines: z.number().int().min(0).max(2000).optional().describe("How many lines from the end of the log (default 200)"),
      },
    },
    async ({ run_id, tail_lines }) => {
      const deny = denyIfMissing(principal, "review:read"); if (deny) return deny;
      const id = run_id.trim().split("/").pop()!; // accept the status link itself
      const run = await queries.getPipelineRun(id);
      if (!run) return asError(`No pipeline run '${id}'.`);
      const sha = run.repo_url && !run.agent_id ? await watchedShaOfRun(run.repo_url, run.id).catch(() => null) : null;
      return asText({
        ...runSummary(run),
        sha,
        review: run.review ?? undefined,
        recommendation: run.recommendation ?? undefined,
        log: run.log ? logExcerpt(run.log, tail_lines ?? 200) : null,
        ...(run.log ? {} : { note: ["pending", "running", "pending_review", "pending_approval"].includes(run.status) ? "No log yet: the run hasn't finished." : "This run recorded no log." }),
      });
    }
  );

  return server;
}

/** Express handler for POST /mcp — stateless Streamable HTTP. */
export function mcpHandler(manager: AgentManager) {
  return async (req: Request, res: Response): Promise<void> => {
    const server = buildMcpServer(manager, req.user!, req.ip || null);
    // Stateless + plain-JSON responses (no SSE): our tools are request/response
    // with no server-initiated stream, so JSON works — and it rides through the
    // existing `/daboss/` nginx proxy (which does NOT set proxy_buffering off,
    // unlike the app's own `/mcp` route) with no shared-infra change. da_boss's
    // MCP is reached at /daboss/mcp; the app's Downstream MCP stays at /mcp — no collision.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "MCP request failed");
      if (!res.headersSent) res.status(500).json({ error: "MCP error" });
    }
  };
}
