import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The watcher's sweep, end to end against the test database: the git host, the
// phase launcher and the notifier are fakes; the stored state, the run rows and the
// commit-status posts (through the real setCommitStatus, on a fake fetch) are real.

const h = vi.hoisted(() => ({
  head: "",
  message: "a change",
  phases: [] as string[],
  /** Push-triggered phases the service reports (it returns none on a repo at 'required'). */
  push: [] as Array<{ phase: string; needs: string[] }>,
  launched: [] as Array<{ runId: string; phase: string; sha?: string; imagesReady?: boolean }>,
  /** Each "build this head's images" pass: the repo and the phases it covered. */
  imagePasses: [] as Array<{ repoUrl: string; fileRef: string; buildRef: string; phases: string[] }>,
  /** What an image pass waits on (a build in progress), and what it reports as unbuildable. */
  imageBuild: (_repoUrl: string): Promise<void> | void => {},
  imageErrors: {} as Record<string, string>,
  /** Run ids whose pod exists in the cluster. */
  pods: new Set<string>(),
  /** Every launch tried (phase), and what the cluster throws at a launch, if anything. */
  attempts: [] as string[],
  refuse: (_phase: string): Error | null => null,
  notes: [] as string[],
  /** Every status post the host received, in order. */
  posts: [] as Array<{ sha: string; context: string; state: string }>,
  /** The host's answer to a status post: an HTTP status, or "network" to fail the request. */
  answer: (_post: { sha: string; context: string; state: string }): number | "network" => 201,
}));

vi.mock("../src/pipeline/service.js", () => ({
  listTestPhases: async () => h.phases,
  listPushPhases: async () => h.push,
  resolvePhase: async (_userId: string, _repoUrl: string, _ref: string, phase: string) => ({ ph: { command: "true" }, secrets: {}, gitToken: "t", phase }),
  launchResolved: async (runId: string, _repoUrl: string, _ref: string, r: { phase: string }, sha?: string, opts?: { imagesReady?: boolean }) => {
    h.attempts.push(r.phase);
    const refusal = h.refuse(r.phase);
    if (refusal) throw refusal;
    h.launched.push({ runId, phase: r.phase, sha, imagesReady: opts?.imagesReady });
    h.pods.add(runId);
  },
  ensurePhaseImages: async (repoUrl: string, fileRef: string, buildRef: string, phases: string[]) => {
    h.imagePasses.push({ repoUrl, fileRef, buildRef, phases });
    await h.imageBuild(repoUrl);
    return h.imageErrors;
  },
}));
vi.mock("../src/agent/pod-dispatcher.js", async (original) => ({
  ...(await original<typeof import("../src/agent/pod-dispatcher.js")>()),
  pipelineRunPodExists: async (runId: string) => h.pods.has(runId),
}));
vi.mock("../src/forge/github.js", async (original) => ({
  ...(await original<typeof import("../src/forge/github.js")>()),
  getBranchHead: async () => h.head,
  getCommitMessage: async () => h.message,
}));
vi.mock("../src/agent/image-prewarm.js", () => ({ prewarmRepoImage: async () => {} }));
vi.mock("../src/notifications/ntfy.js", () => ({ sendNotification: async (title: string) => { h.notes.push(title); } }));

import { ApiException } from "@kubernetes/client-node";
import * as queries from "../src/db/queries.js";
import { LocalAesCipher, setCipher } from "../src/crypto/cipher.js";
import { config } from "../src/config.js";
import { getPool } from "../src/db/index.js";
import { sweepRepo, type WatchState } from "../src/pipeline/main-watch.js";

const REPO = "https://github.com/example/app";
const USER = "usr_watch";
const KEY = Buffer.alloc(32, 5).toString("base64");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const sweep = () => { const p = sweepRepo(REPO, USER); sweeps.push(p.catch(() => {})); return p; };
const runsOf = async (repoUrl = REPO) =>
  (await getPool().query<{ id: string; phase: string; status: string; log: string | null }>(
    "SELECT id, phase, status, log FROM pipeline_runs WHERE repo_url = $1", [repoUrl])).rows;
/** A promise to hold something open with, and the call that lets it go. Whatever a
 *  failed test left held is let go after it, so no sweep stays in flight into the next test. */
const held: Array<() => void> = [];
const sweeps: Array<Promise<unknown>> = [];
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  held.push(resolve);
  return { promise, resolve };
}
const getState = async (): Promise<WatchState> => JSON.parse((await queries.getAppSetting(`main_watch:${REPO}`))!);
const setState = (st: WatchState) => queries.setAppSetting(`main_watch:${REPO}`, JSON.stringify(st));
const postsFor = (context: string, sha = SHA_A) => h.posts.filter((p) => p.context === context && p.sha === sha);

/** A head under test whose runs have all finished: the next sweep concludes it. */
async function finishedHead(sha: string, runs: Record<string, string>): Promise<void> {
  const runIds: string[] = [];
  for (const [phase, status] of Object.entries(runs)) {
    const id = `run_${phase}_${sha.slice(0, 4)}`;
    await queries.insertPipelineRun({ id, repoUrl: REPO, ref: "main", phase, status, createdByUserId: USER });
    runIds.push(id);
  }
  await setState({ sha, status: "testing", runIds, queued: [] });
}

const saved = {
  commitStatus: config.commitStatus, retry: config.commitStatusRetrySeconds, publicUrl: config.publicUrl,
  settle: config.mainWatchSettleSeconds, cap: config.mainWatchMaxParallel, quotaWait: config.mainWatchQuotaWaitMinutes,
};

beforeEach(async () => {
  setCipher(new LocalAesCipher(KEY));
  await queries.createUser({ id: USER, email: "watch@example.test" });
  await queries.upsertUserGitCredential(USER, await new LocalAesCipher(KEY).encrypt("token"));
  Object.assign(h, {
    head: SHA_A, message: "a change", phases: [], push: [], launched: [], notes: [], posts: [], answer: () => 201,
    imagePasses: [], imageBuild: () => {}, imageErrors: {}, pods: new Set<string>(), attempts: [], refuse: () => null,
  });
  Object.assign(config, { commitStatus: true, commitStatusRetrySeconds: [0, 0], publicUrl: "", mainWatchSettleSeconds: 0, mainWatchMaxParallel: 0, mainWatchQuotaWaitMinutes: 30 });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body?: string }) => {
    const m = /\/statuses\/([0-9a-f]+)$/.exec(String(url));
    if (!m) throw new Error(`unexpected request in a sweep test: ${url}`);
    const body = JSON.parse(init.body ?? "{}") as { context: string; state: string };
    const post = { sha: m[1], context: body.context, state: body.state };
    h.posts.push(post);
    const a = h.answer(post);
    if (a === "network") throw new Error("socket hang up");
    return { ok: a >= 200 && a < 300, status: a } as Response;
  }));
});

afterEach(async () => {
  for (const release of held.splice(0)) release();
  await Promise.all(sweeps.splice(0));
  setCipher(null);
  vi.unstubAllGlobals();
  Object.assign(config, {
    commitStatus: saved.commitStatus, commitStatusRetrySeconds: saved.retry, publicUrl: saved.publicUrl,
    mainWatchSettleSeconds: saved.settle, mainWatchMaxParallel: saved.cap, mainWatchQuotaWaitMinutes: saved.quotaWait,
  });
});

describe("concluding: a final commit status the host didn't take", () => {
  it("is tried again at once, then on later sweeps from the stored run, until the host takes it", async () => {
    await finishedHead(SHA_A, { "test-api": "passed", "test-web": "passed" });
    let down = true;
    h.answer = (p) => (p.context === "daboss/test-web" && down ? (postsFor("daboss/test-web").length === 1 ? "network" : 502) : 201);

    await sweep();
    // test-api went through first time; test-web got its three tries (a network error, then 502s).
    expect(postsFor("daboss/test-api")).toEqual([{ sha: SHA_A, context: "daboss/test-api", state: "success" }]);
    expect(postsFor("daboss/test-web")).toHaveLength(3);
    let st = await getState();
    expect(st.status).toBe("concluding");
    expect(st.result).toBe("green");
    expect(st.unposted?.map((u) => u.runId)).toEqual(["run_test-web_aaaa"]);

    // Still down: one more try per sweep, and the head stays concluding.
    await sweep();
    expect(postsFor("daboss/test-web")).toHaveLength(4);
    expect((await getState()).status).toBe("concluding");

    // The host is back: the owed status is posted from the run row, nothing else is re-sent.
    down = false;
    await sweep();
    expect(postsFor("daboss/test-web").at(-1)).toEqual({ sha: SHA_A, context: "daboss/test-web", state: "success" });
    expect(postsFor("daboss/test-api")).toHaveLength(1);
    st = await getState();
    expect(st.status).toBe("green");
    expect(st.unposted).toBeUndefined();
    expect(st.result).toBeUndefined();

    // Concluded for good: later sweeps post nothing.
    const before = h.posts.length;
    await sweep();
    expect(h.posts).toHaveLength(before);
  });

  it("a red head is reported red on the commit and notified once, however long the status takes", async () => {
    await finishedHead(SHA_A, { "test-api": "failed" });
    h.answer = () => 503;
    await sweep();
    await sweep();
    expect((await getState()).status).toBe("concluding");
    expect((await getState()).result).toBe("red");
    h.answer = () => 201;
    await sweep();
    expect((await getState()).status).toBe("red");
    expect(h.posts.at(-1)).toEqual({ sha: SHA_A, context: "daboss/test-api", state: "failure" });
    expect(h.notes).toHaveLength(1);
  });

  it("a refusal (the token can't write statuses) is not retried and concludes at once", async () => {
    await finishedHead(SHA_A, { "test-api": "passed" });
    h.answer = () => 403;
    await sweep();
    expect(h.posts).toHaveLength(1);
    const st = await getState();
    expect(st.status).toBe("green");
    expect(st.unposted).toBeUndefined();
  });

  it("once one post has run out of tries, the rest of the sweep's posts get one try each", async () => {
    await finishedHead(SHA_A, { "test-api": "passed", "test-web": "passed", "test-docs": "passed" });
    h.answer = () => 500;
    await sweep();
    expect(postsFor("daboss/test-api")).toHaveLength(3);
    expect(postsFor("daboss/test-web")).toHaveLength(1);
    expect(postsFor("daboss/test-docs")).toHaveLength(1);
    expect((await getState()).unposted).toHaveLength(3);
  });

  it("does not hold back a newer head, and the older commit still gets its result", async () => {
    await finishedHead(SHA_A, { "test-api": "passed" });
    h.answer = () => 502;
    await sweep();
    expect((await getState()).status).toBe("concluding");

    // main moves while the status is still owed: the new head is tested.
    h.head = SHA_B;
    h.phases = ["test-api"];
    await sweep();
    let st = await getState();
    expect(st.sha).toBe(SHA_B);
    expect(st.status).toBe("testing");
    expect(h.launched.map((l) => l.sha)).toEqual([SHA_B]);
    expect(st.unposted?.map((u) => u.sha)).toEqual([SHA_A]);

    h.answer = () => 201;
    await sweep();
    st = await getState();
    expect(st.unposted).toBeUndefined();
    expect(postsFor("daboss/test-api", SHA_A).at(-1)?.state).toBe("success");
  });

  it("with statuses off nothing is posted and the head concludes as before", async () => {
    config.commitStatus = false;
    await finishedHead(SHA_A, { "test-api": "passed" });
    await sweep();
    expect(h.posts).toHaveLength(0);
    expect((await getState()).status).toBe("green");
  });
});

describe("launching while an image is still building", () => {
  it("ticks during the build launch nothing more: each phase runs once", async () => {
    h.phases = ["test-api", "test-web", "test-docs"];
    const build = deferred(), building = deferred();
    h.imageBuild = () => { building.resolve(); return build.promise; };

    const first = sweep();
    await building.promise;

    // Before the build returns, every phase already reads as in flight: off the
    // queue, with a run row and its id in the saved state. No pod exists yet.
    const during = await getState();
    expect(during.queued).toEqual([]);
    expect(during.runIds).toHaveLength(3);
    expect(during.launching).toEqual(during.runIds);
    expect((await runsOf()).map((r) => [r.phase, r.status]).sort()).toEqual([["test-api", "pending"], ["test-docs", "pending"], ["test-web", "pending"]]);
    expect(h.launched).toEqual([]);

    // The timer keeps ticking while the build runs.
    expect(await sweep()).toBe(false);
    expect(await sweep()).toBe(false);
    expect(await getState()).toEqual(during);

    build.resolve();
    expect(await first).toBe(true);
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web", "test-docs"]);
    expect(await runsOf()).toHaveLength(3);
    const after = await getState();
    expect(after.runIds).toEqual(during.runIds);
    expect(after.launching).toBeUndefined();

    // And the sweeps after it wait on those three runs.
    expect(await sweep()).toBe(true);
    expect(h.launched).toHaveLength(3);
    expect(await runsOf()).toHaveLength(3);
  });

  it("holds the parallel cap through a build, and builds a head's images once for all its phases", async () => {
    h.phases = ["test-api", "test-web", "test-docs"];
    config.mainWatchMaxParallel = 2;
    const build = deferred(), building = deferred();
    h.imageBuild = () => { building.resolve(); return build.promise; };

    const first = sweep();
    await building.promise;
    expect(await sweep()).toBe(false);
    build.resolve();
    await first;

    // One image pass, for the launched AND the queued phases, at the head's commit, before any pod.
    expect(h.imagePasses).toEqual([{ repoUrl: REPO, fileRef: SHA_A, buildRef: "main", phases: ["test-api", "test-web", "test-docs"] }]);
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web"]);
    let st = await getState();
    expect(st.queued).toEqual(["test-docs"]);
    expect(st.imagesReady).toBe(true);

    await sweep(); // both slots taken
    expect(h.launched).toHaveLength(2);

    // A slot frees: the queued phase starts with no second image pass and no build of its own.
    await queries.updatePipelineRun(st.runIds[0], { status: "passed", completed: true });
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web", "test-docs"]);
    expect(h.imagePasses).toHaveLength(1);
    expect(h.launched.every((l) => l.imagesReady === true && l.sha === SHA_A)).toBe(true);
    st = await getState();
    expect(st.queued).toEqual([]);
    expect(st.runIds).toHaveLength(3);
  });

  it("a build of one repo doesn't hold up another repo's sweep", async () => {
    const OTHER = "https://github.com/example/other";
    h.phases = ["test"];
    const build = deferred(), building = deferred();
    h.imageBuild = (repoUrl) => { if (repoUrl === REPO) { building.resolve(); return build.promise; } };

    const first = sweep();
    await building.promise;
    expect(await sweepRepo(OTHER, USER)).toBe(true);
    expect((await runsOf(OTHER)).map((r) => r.phase)).toEqual(["test"]);
    build.resolve();
    await first;
  });

  it("a phase whose image can't be built is an error run (queued ones too); the rest launch", async () => {
    h.phases = ["test-api", "test-web", "test-docs"];
    config.mainWatchMaxParallel = 2;
    h.imageErrors = { "test-web": "image tools:1 could not be built: no such Dockerfile", "test-docs": "image tools:1 could not be built: no such Dockerfile" };

    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api"]);
    const runs = await runsOf();
    expect(runs.map((r) => [r.phase, r.status]).sort()).toEqual([["test-api", "pending"], ["test-docs", "error"], ["test-web", "error"]]);
    expect(runs.find((r) => r.phase === "test-docs")?.log).toContain("could not be built: no such Dockerfile");
    const st = await getState();
    expect(st.queued).toEqual([]);
    expect(st.runIds).toHaveLength(3);

    // The head concludes red with a final status for every phase.
    await queries.updatePipelineRun(runs.find((r) => r.phase === "test-api")!.id, { status: "passed", completed: true });
    await sweep();
    expect((await getState()).status).toBe("red");
    expect(h.posts.filter((p) => p.state !== "pending").map((p) => [p.context, p.state]).sort())
      .toEqual([["daboss/test-api", "success"], ["daboss/test-docs", "error"], ["daboss/test-web", "error"]]);
  });

  it("when the image pass itself fails, each launch checks its own images as before", async () => {
    h.phases = ["test"];
    h.imageBuild = () => { throw new Error("git host unreachable"); };
    await sweep();
    expect(h.launched).toMatchObject([{ phase: "test", imagesReady: false }]);
    expect((await getState()).imagesReady).toBeUndefined();
  });
});

describe("a launch interrupted by a restart", () => {
  it("is queued again when its pod was never created, and left alone when it was", async () => {
    // What a process stopped mid-build leaves behind: runs recorded as launching, still pending.
    await queries.insertPipelineRun({ id: "run_never", repoUrl: REPO, ref: "main", phase: "test-api", status: "pending", createdByUserId: USER });
    await queries.insertPipelineRun({ id: "run_started", repoUrl: REPO, ref: "main", phase: "test-web", status: "pending", createdByUserId: USER });
    h.pods.add("run_started");
    await setState({ sha: SHA_A, status: "testing", runIds: ["run_never", "run_started"], launching: ["run_never", "run_started"], queued: ["test-docs"] });

    await sweep();

    const never = (await runsOf()).find((r) => r.id === "run_never")!;
    expect(never.status).toBe("aborted");
    expect(never.log).toContain("interrupted");
    expect((await queries.getPipelineRun("run_started"))?.status).toBe("pending");
    // test-api is launched again (first), then the phase that was still queued.
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-docs"]);
    const st = await getState();
    expect(st.runIds).not.toContain("run_never");
    expect(st.runIds).toContain("run_started");
    expect(st.runIds).toHaveLength(3);
    expect(st.launching).toBeUndefined();
    expect(st.queued).toEqual([]);
  });

  it("a run that already reported in is not touched", async () => {
    await queries.insertPipelineRun({ id: "run_going", repoUrl: REPO, ref: "main", phase: "test", status: "running", createdByUserId: USER });
    await setState({ sha: SHA_A, status: "testing", runIds: ["run_going"], launching: ["run_going"], queued: [] });
    await sweep();
    expect((await queries.getPipelineRun("run_going"))?.status).toBe("running");
    expect(h.launched).toEqual([]);
    expect((await getState()).launching).toBeUndefined();
  });
});

describe("a launch the namespace quota refuses", () => {
  // What the cluster answers when the pod doesn't fit the namespace's ResourceQuota right now.
  const quotaFull = () => new ApiException(403, "Forbidden", JSON.stringify({
    kind: "Status", status: "Failure", reason: "Forbidden", code: 403,
    message: 'pods "daboss-pl-run-x" is forbidden: exceeded quota: compute, requested: requests.memory=2Gi, used: requests.memory=7Gi, limited: requests.memory=8Gi',
  }), {});
  const finish = async (phase: string, status: string) =>
    queries.updatePipelineRun(h.launched.find((l) => l.phase === phase)!.runId, { status, completed: true });

  it("leaves the phase queued with no run recorded, and starts it on a later sweep", async () => {
    h.phases = ["test-api", "test-web", "test-docs"];
    let full = true;
    h.refuse = (phase) => (full && phase !== "test-api" ? quotaFull() : null);

    await sweep();
    // test-api fit; test-web was refused; test-docs wasn't even tried (it would be refused too).
    expect(h.attempts).toEqual(["test-api", "test-web"]);
    let st = await getState();
    expect(st.status).toBe("testing");
    expect(st.queued).toEqual(["test-web", "test-docs"]);
    expect(st.runIds).toHaveLength(1);
    expect(st.launching).toBeUndefined();
    expect(st.quotaSince).toBeGreaterThan(0);
    // Nothing that reads as a result: the only run row is the phase that started.
    expect((await runsOf()).map((r) => [r.phase, r.status])).toEqual([["test-api", "pending"]]);
    // The commit shows the two as waiting.
    expect(h.posts.filter((p) => p.state === "pending").map((p) => p.context).sort())
      .toEqual(["daboss/test-api", "daboss/test-docs", "daboss/test-web"]);

    // Still full: tried again (one launch), still queued, still no rows, no repeated "queued" posts.
    const posted = h.posts.length;
    await sweep();
    expect(h.attempts).toEqual(["test-api", "test-web", "test-web"]);
    expect((await getState()).queued).toEqual(["test-web", "test-docs"]);
    expect(await runsOf()).toHaveLength(1);
    expect(h.posts).toHaveLength(posted);

    // Even with every started run finished, the head is not concluded while phases wait.
    await finish("test-api", "passed");
    await sweep();
    expect((await getState()).status).toBe("testing");

    // Room again: both start, and the head goes green on their results alone.
    full = false;
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web", "test-docs"]);
    st = await getState();
    expect(st.queued).toEqual([]);
    expect(st.quotaSince).toBeUndefined();
    await finish("test-web", "passed");
    await finish("test-docs", "passed");
    await sweep();
    expect((await getState()).status).toBe("green");
    expect((await runsOf()).map((r) => r.status)).toEqual(["passed", "passed", "passed"]);
    expect(h.notes).toEqual([]);
  });

  it("is recorded as the phase's error once it has been refused for longer than the wait", async () => {
    h.phases = ["test-api", "test-web"];
    h.refuse = () => quotaFull();
    await sweep();
    expect((await getState()).queued).toEqual(["test-api", "test-web"]);
    expect(await runsOf()).toEqual([]);

    // 31 minutes of refusals later (the wait is 30).
    await setState({ ...(await getState()), quotaSince: Date.now() - 31 * 60_000 });
    await sweep();
    const runs = await runsOf();
    expect(runs.map((r) => [r.phase, r.status]).sort()).toEqual([["test-api", "error"], ["test-web", "error"]]);
    expect(runs[0].log).toContain("refused by the namespace quota for 31 minutes");
    expect(runs[0].log).toContain("exceeded quota");
    await sweep();
    expect((await getState()).status).toBe("red");
  });

  it("a phase whose image can't be built is its error at once, not queued again with the refused ones", async () => {
    h.phases = ["test-api", "test-web", "test-docs"];
    h.imageErrors = { "test-docs": "image tools:1 could not be built: no such Dockerfile" };
    let full = true;
    h.refuse = () => (full ? quotaFull() : null);

    // The first launch (index 0) is refused; test-docs, later in the batch, has no image.
    await sweep();
    expect(h.attempts).toEqual(["test-api"]);
    let st = await getState();
    expect(st.queued).toEqual(["test-api", "test-web"]);
    expect(st.imagesReady).toBe(true);
    expect(st.launching).toBeUndefined();
    let runs = await runsOf();
    expect(runs.map((r) => [r.phase, r.status])).toEqual([["test-docs", "error"]]);
    expect(runs[0].log).toContain("could not be built: no such Dockerfile");

    // Room again: only the phases with images start; test-docs is never launched without one.
    full = false;
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web"]);
    st = await getState();
    expect(st.queued).toEqual([]);
    await finish("test-api", "passed");
    await finish("test-web", "passed");
    await sweep();
    expect((await getState()).status).toBe("red");
    runs = await runsOf();
    expect(runs.map((r) => [r.phase, r.status]).sort()).toEqual([["test-api", "passed"], ["test-docs", "error"], ["test-web", "passed"]]);
  });

  it("with no wait configured, a refusal is an error at once (the old behaviour)", async () => {
    config.mainWatchQuotaWaitMinutes = 0;
    h.phases = ["test"];
    h.refuse = () => quotaFull();
    await sweep();
    expect((await runsOf()).map((r) => r.status)).toEqual(["error"]);
    expect((await getState()).queued).toEqual([]);
  });

  it("any other refusal is still the phase's error", async () => {
    h.phases = ["test-api", "test-web"];
    h.refuse = (phase) => (phase === "test-api"
      ? new ApiException(403, "Forbidden", JSON.stringify({ message: 'pods "daboss-pl-run-x" is forbidden: violates PodSecurity "restricted:latest"' }), {})
      : null);
    await sweep();
    expect((await runsOf()).map((r) => [r.phase, r.status]).sort()).toEqual([["test-api", "error"], ["test-web", "pending"]]);
    expect((await getState()).queued).toEqual([]);
  });
});

describe("push-triggered phases (on_push, on a repo whose deploy approval allows them)", () => {
  const finish = async (phase: string, status: string) =>
    queries.updatePipelineRun(h.launched.find((l) => l.phase === phase)!.runId, { status, completed: true });
  const runsBy = async (phase: string) => (await runsOf()).filter((r) => r.phase === phase);

  it("waits for the tests it needs, then runs at the pushed commit; each status shows as its run finishes", async () => {
    h.phases = ["test-api", "test-web"];
    h.push = [{ phase: "ship", needs: ["test-api"] }];
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "test-web"]);
    expect((await getState()).waiting).toEqual([{ phase: "ship", needs: ["test-api"] }]);
    expect(postsFor("daboss/ship")).toEqual([{ sha: SHA_A, context: "daboss/ship", state: "pending" }]);

    // test-api passes while test-web still runs: its success is on the commit now, and ship starts.
    await finish("test-api", "passed");
    await sweep();
    expect(postsFor("daboss/test-api").map((p) => p.state)).toEqual(["pending", "success"]);
    await sweep(); // the promoted phase launches on the fill
    expect(h.launched.find((l) => l.phase === "ship")).toMatchObject({ sha: SHA_A });
    expect((await getState()).status).toBe("testing");

    await finish("test-web", "passed");
    await finish("ship", "passed");
    await sweep();
    expect((await getState()).status).toBe("green");
    // Each phase's final status once: test-api's early one isn't posted again at conclude.
    expect(postsFor("daboss/test-api").map((p) => p.state)).toEqual(["pending", "success"]);
    expect(postsFor("daboss/ship").at(-1)!.state).toBe("success");
  });

  it("is not run when a test it needs fails on that commit", async () => {
    h.phases = ["test-api"];
    h.push = [{ phase: "ship", needs: ["test-api"] }];
    await sweep();
    await finish("test-api", "failed");
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api"]);
    expect((await runsBy("ship"))[0]).toMatchObject({ status: "aborted", log: expect.stringContaining("test-api failed on this commit") });
    await sweep();
    expect((await getState()).status).toBe("red");
  });

  it("is skipped when main moved on before it started (a superseded head)", async () => {
    config.mainWatchSettleSeconds = 60; // coalescing: the head under test concludes before the next one launches
    await queries.insertPipelineRun({ id: "run_api_a", repoUrl: REPO, ref: "main", phase: "test-api", status: "running", createdByUserId: USER });
    await setState({ sha: SHA_A, status: "testing", runIds: ["run_api_a"], queued: [], waiting: [{ phase: "ship", needs: ["test-api"] }] });
    h.head = SHA_B;
    await sweep();
    expect((await runsBy("ship"))[0]).toMatchObject({ status: "aborted", log: expect.stringContaining(`main moved on to ${SHA_B.slice(0, 7)}`) });
    expect(h.launched).toEqual([]);
  });

  it("runs one at a time per repo: an unfinished run of the phase holds the next one", async () => {
    await queries.insertPipelineRun({ id: "run_ship_old", repoUrl: REPO, ref: "main", phase: "ship", status: "running", createdByUserId: USER });
    h.phases = ["test-api"];
    h.push = [{ phase: "ship", needs: [] }];
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api"]);
    expect((await getState()).waiting).toEqual([{ phase: "ship", needs: [] }]);
    await queries.updatePipelineRun("run_ship_old", { status: "passed", completed: true });
    await sweep();
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "ship"]);
  });

  it("with no needs, starts with the tests in the first sweep", async () => {
    h.phases = ["test-api"];
    h.push = [{ phase: "ship", needs: [] }];
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["test-api", "ship"]);
    expect(h.launched.every((l) => l.sha === SHA_A)).toBe(true);
  });

  it("a repo with only push-triggered phases (no tests) still runs them", async () => {
    h.push = [{ phase: "ship", needs: [] }];
    await sweep();
    expect(h.launched.map((l) => l.phase)).toEqual(["ship"]);
  });
});
