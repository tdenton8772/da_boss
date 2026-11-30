import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The two sweeps that tidy pipeline pods and their runs, against a fake cluster:
//  - a finished pod is kept for a grace period so its log can still be read, and
//    whatever only the pod can tell is stored before the pod is deleted;
//  - a run whose pod is gone is closed, not left "running".

const k = vi.hoisted(() => ({
  pods: new Map<string, Record<string, any>>(),
  secrets: new Set<string>(),
  logs: new Map<string, string>(),
  deleted: [] as string[],
  /** Runs just before a pod is deleted (to look at what is stored by then). */
  beforeDelete: null as null | ((name: string) => Promise<void>),
}));
vi.mock("@kubernetes/client-node", () => {
  const notFound = () => Object.assign(new Error("not found"), { code: 404 });
  const core = {
    listNamespacedPod: async ({ labelSelector }: { labelSelector: string }) => {
      const set = /^app in \((.*)\)$/.exec(labelSelector);
      const apps = set ? set[1].split(",") : [labelSelector.replace(/^app=/, "")];
      return { items: [...k.pods.values()].filter((p) => apps.includes(p.metadata.labels.app)) };
    },
    deleteNamespacedPod: async ({ name }: { name: string }) => {
      await k.beforeDelete?.(name);
      k.pods.delete(name);
      k.deleted.push(name);
    },
    deleteNamespacedSecret: async ({ name }: { name: string }) => {
      if (!k.secrets.delete(name)) throw notFound();
    },
    readNamespacedPodLog: async ({ name }: { name: string }) => k.logs.get(name) ?? "",
    listNamespacedEvent: async () => ({ items: [] }),
  };
  class CoreV1Api {}
  class KubeConfig {
    loadFromCluster() {}
    makeApiClient() { return core; }
  }
  return { KubeConfig, CoreV1Api };
});

const { reapFinishedAgentPods, reapOrphanedPipelineRuns, podFinishedAt } = await import("../src/agent/pod-dispatcher.js");
const queries = await import("../src/db/queries.js");
const { getPool, resetDb } = await import("../src/db/index.js");
const { config } = await import("../src/config.js");

const NOW = Date.parse("2026-03-01T12:00:00Z");
const SECOND = 1000, MINUTE = 60 * SECOND;
const REPO = "https://github.com/example/app";

interface PodOpts {
  app?: string; phase: string; runId?: string; agentId?: string;
  /** Seconds before NOW that its container stopped; omit for a pod that doesn't say. */
  finishedAgo?: number;
  /** An init container that failed with this exit code (the pod never ran its task). */
  cloneExit?: number;
}
function addPod(name: string, o: PodOpts): void {
  const app = o.app ?? "daboss-pipeline";
  const terminated = o.finishedAgo === undefined ? undefined
    : { exitCode: o.phase === "Failed" && o.cloneExit === undefined ? 1 : 0, finishedAt: new Date(NOW - o.finishedAgo * SECOND) };
  k.pods.set(name, {
    metadata: {
      name, uid: `uid-${name}`, labels: { app },
      annotations: { ...(o.runId ? { "daboss.run-id": o.runId } : {}), ...(o.agentId ? { "daboss.agent-id": o.agentId } : {}) },
    },
    status: {
      phase: o.phase,
      ...(o.cloneExit !== undefined
        ? { initContainerStatuses: [{ name: "clone", state: { terminated: { exitCode: o.cloneExit, reason: "Error", finishedAt: new Date(NOW - (o.finishedAgo ?? 0) * SECOND) } } }] }
        : {}),
      containerStatuses: terminated && o.cloneExit === undefined ? [{ name: "runner", state: { terminated } }] : [],
    },
  });
  if (app === "daboss-pipeline") k.secrets.add(`${name}-cred`);
}
const seedRun = (id: string, status: string) => queries.insertPipelineRun({ id, repoUrl: REPO, ref: "main", phase: "test", status });
const runOf = async (id: string) => (await queries.getPipelineRun(id))!;

const savedGrace = config.pipelinePodGraceSeconds;
beforeEach(async () => {
  k.pods.clear(); k.secrets.clear(); k.logs.clear(); k.deleted = []; k.beforeDelete = null;
  config.pipelinePodGraceSeconds = 300;
  // Both sweeps remember pods between calls; an empty cluster and an empty database make them forget.
  await reapFinishedAgentPods(NOW);
  await reapOrphanedPipelineRuns(NOW);
});
afterEach(() => { config.pipelinePodGraceSeconds = savedGrace; });

describe("a finished pipeline pod is kept for a grace period", () => {
  it("stays readable until the grace is over, while its credential secret goes at once", async () => {
    addPod("daboss-pl-run-a", { phase: "Succeeded", runId: "run_a", finishedAgo: 10 });
    await reapFinishedAgentPods(NOW);
    expect(k.pods.has("daboss-pl-run-a")).toBe(true);
    expect(k.secrets.has("daboss-pl-run-a-cred")).toBe(false);

    await reapFinishedAgentPods(NOW + 289 * SECOND); // finished 299s ago
    expect(k.pods.has("daboss-pl-run-a")).toBe(true);
    await reapFinishedAgentPods(NOW + 291 * SECOND); // finished 301s ago
    expect(k.deleted).toEqual(["daboss-pl-run-a"]);
  });

  it("the grace is a setting; 0 deletes a finished pod at first sight", async () => {
    config.pipelinePodGraceSeconds = 0;
    addPod("daboss-pl-run-b", { phase: "Succeeded", runId: "run_b", finishedAgo: 1 });
    await reapFinishedAgentPods(NOW);
    expect(k.deleted).toEqual(["daboss-pl-run-b"]);
    expect(k.secrets.size).toBe(0);
  });

  it("a pod with the pipeline label that carries no run gets the same grace", async () => {
    addPod("adhoc-suite", { phase: "Succeeded", finishedAgo: 5 });
    await reapFinishedAgentPods(NOW);
    await reapFinishedAgentPods(NOW + 4 * MINUTE);
    expect(k.pods.has("adhoc-suite")).toBe(true);
    await reapFinishedAgentPods(NOW + 5 * MINUTE);
    expect(k.deleted).toEqual(["adhoc-suite"]);
  });

  it("a pod that doesn't say when it finished is kept from when it was first seen", async () => {
    addPod("daboss-pl-run-c", { phase: "Failed" });
    expect(podFinishedAt(k.pods.get("daboss-pl-run-c") as never)).toBeNull();
    await reapFinishedAgentPods(NOW);
    await reapFinishedAgentPods(NOW + 299 * SECOND);
    expect(k.pods.has("daboss-pl-run-c")).toBe(true);
    await reapFinishedAgentPods(NOW + 301 * SECOND);
    expect(k.deleted).toEqual(["daboss-pl-run-c"]);
  });

  it("pods still running are left alone, and finished agent and cleanup pods go at once as before", async () => {
    addPod("daboss-pl-run-d", { phase: "Running", runId: "run_d" });
    addPod("daboss-cleanup-x", { app: "daboss-cleanup", phase: "Succeeded", finishedAgo: 1 });
    addPod("daboss-agent-y", { app: "daboss-agent", phase: "Succeeded", agentId: "ag_y", finishedAgo: 1 });
    await reapFinishedAgentPods(NOW);
    expect(k.deleted.sort()).toEqual(["daboss-agent-y", "daboss-cleanup-x"]);
    expect(k.pods.has("daboss-pl-run-d")).toBe(true);
  });
});

describe("what only a failed pod can tell is stored before the pod is deleted", () => {
  const failedClone = (name: string, runId: string) => {
    addPod(name, { phase: "Failed", runId, finishedAgo: 2, cloneExit: 128 });
    k.logs.set(name, "Cloning into '/work'...\nfatal: could not read from remote repository\n");
  };

  it("the run is failed with the pod's reason and log tail by the time the pod goes", async () => {
    config.pipelinePodGraceSeconds = 0;
    await seedRun("run_e", "pending");
    failedClone("daboss-pl-run-e", "run_e");
    let storedAtDelete = "";
    k.beforeDelete = async () => { storedAtDelete = (await runOf("run_e")).status; };

    await reapFinishedAgentPods(NOW);
    expect(k.deleted).toEqual(["daboss-pl-run-e"]);
    expect(storedAtDelete).toBe("failed");
    const run = await runOf("run_e");
    expect(run.log).toContain("container clone (exit code 128)");
    expect(run.log).toContain("could not read from remote repository");
    expect(run.completed_at).toBeTruthy();
  });

  it("with a grace, the run still gets its result at first sight, not when the pod is finally deleted", async () => {
    await seedRun("run_f", "running");
    failedClone("daboss-pl-run-f", "run_f");
    await reapFinishedAgentPods(NOW);
    expect((await runOf("run_f")).status).toBe("failed");
    expect(k.pods.has("daboss-pl-run-f")).toBe(true);
  });

  it("if the result can't be stored, the pod (and its log) is kept for the next sweep", async () => {
    config.pipelinePodGraceSeconds = 0;
    await seedRun("run_g", "pending");
    failedClone("daboss-pl-run-g", "run_g");
    addPod("daboss-pl-run-h", { phase: "Succeeded", runId: "run_h", finishedAgo: 1 });

    const pool = getPool();
    resetDb(null); // the database is unreachable
    await reapFinishedAgentPods(NOW);
    resetDb(pool);
    // The failed pod is still there; the other finished pod was not held up by it.
    expect(k.pods.has("daboss-pl-run-g")).toBe(true);
    expect(k.deleted).toEqual(["daboss-pl-run-h"]);
    expect((await runOf("run_g")).status).toBe("pending");

    await reapFinishedAgentPods(NOW + 10 * SECOND);
    expect((await runOf("run_g")).status).toBe("failed");
    expect((await runOf("run_g")).log).toContain("could not read from remote repository");
    expect(k.deleted).toEqual(["daboss-pl-run-h", "daboss-pl-run-g"]);
  });

  it("a result the pod recorded itself is never overwritten", async () => {
    await seedRun("run_i", "passed");
    addPod("daboss-pl-run-i", { phase: "Failed", runId: "run_i", finishedAgo: 1 });
    await reapFinishedAgentPods(NOW);
    expect((await runOf("run_i")).status).toBe("passed");
  });
});

describe("a run whose pod no longer exists", () => {
  // Run rows are stamped by the database's clock, so these sweeps run at the real time.
  const soon = () => Date.now() + MINUTE;
  const pastTheGrace = () => Date.now() + 20 * MINUTE;

  it("is aborted as soon as a pod that was seen is gone, saying why — even while a build is in flight", async () => {
    await seedRun("run_j", "running");
    addPod("daboss-pl-run-j", { phase: "Running", runId: "run_j" });
    await reapFinishedAgentPods(); // the pod is seen
    await reapOrphanedPipelineRuns(soon());
    expect((await runOf("run_j")).status).toBe("running");

    k.pods.delete("daboss-pl-run-j"); // someone deletes it
    addPod("daboss-build-tools", { app: "daboss-build", phase: "Running" });
    await reapOrphanedPipelineRuns(soon());

    const run = await runOf("run_j");
    expect(run.status).toBe("aborted");
    expect(run.log).toContain("pod no longer exists");
    expect(run.completed_at).toBeTruthy();
  });

  it("a pod deleted before it reported in (still pending) is treated the same", async () => {
    await seedRun("run_k", "pending");
    addPod("daboss-pl-run-k", { phase: "Pending", runId: "run_k" });
    await reapOrphanedPipelineRuns(soon());
    expect((await runOf("run_k")).status).toBe("pending");
    k.pods.delete("daboss-pl-run-k");
    await reapOrphanedPipelineRuns(soon());
    expect((await runOf("run_k")).status).toBe("aborted");
  });

  it("a run marked running before any pod existed keeps the launch grace (a branch deploy waiting on its image)", async () => {
    await seedRun("run_l", "running");
    await reapOrphanedPipelineRuns(soon());
    expect((await runOf("run_l")).status).toBe("running");
    // Past the grace, but a build is in flight: still left alone.
    addPod("daboss-build-tools", { app: "daboss-build", phase: "Running" });
    await reapOrphanedPipelineRuns(pastTheGrace());
    expect((await runOf("run_l")).status).toBe("running");
    // Past the grace and nothing building: orphaned, as before.
    k.pods.delete("daboss-build-tools");
    await reapOrphanedPipelineRuns(pastTheGrace());
    const run = await runOf("run_l");
    expect(run.status).toBe("aborted");
    expect(run.log).toContain("Orphaned");
  });

  it("a run with a live pod, or one a live agent is executing, is never touched", async () => {
    await seedRun("run_m", "running");
    addPod("daboss-pl-run-m", { phase: "Running", runId: "run_m" });
    await queries.insertAgent({
      id: "ag_deployer", name: "deploy", prompt: "deploy", cwd: "/work", state: "running", priority: "medium",
      permission_mode: "bypassPermissions", sdk_session_id: null, model: "m", max_turns: 10, max_budget_usd: 5,
      error_message: null, supervisor_instructions: "", permission_policy: "auto",
    });
    await seedRun("run_n", "running");
    await queries.setAgentPipelineRun("ag_deployer", "run_n");
    addPod("daboss-agent-deployer", { app: "daboss-agent", phase: "Running", agentId: "ag_deployer" });

    await reapOrphanedPipelineRuns(pastTheGrace());
    expect((await runOf("run_m")).status).toBe("running");
    expect((await runOf("run_n")).status).toBe("running");
  });
});

describe("abortPipelineRunIfUnfinished", () => {
  it("aborts a run nothing has finished", async () => {
    await seedRun("run_open", "running");
    expect(await queries.abortPipelineRunIfUnfinished("run_open", "its pod is gone")).toBe(true);
    const run = await runOf("run_open");
    expect([run.status, run.log]).toEqual(["aborted", "its pod is gone"]);
    expect(run.completed_at).toBeTruthy();
  });

  it("leaves a run that recorded its own result in the meantime", async () => {
    for (const status of ["passed", "failed", "error", "aborted", "pending_review"]) {
      await seedRun(`run_${status}`, status);
      expect(await queries.abortPipelineRunIfUnfinished(`run_${status}`, "late")).toBe(false);
      expect((await runOf(`run_${status}`)).status).toBe(status);
    }
  });
});
