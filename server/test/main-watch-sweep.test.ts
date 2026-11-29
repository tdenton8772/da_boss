import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The watcher's sweep, end to end against the test database: the git host, the
// phase launcher and the notifier are fakes; the stored state, the run rows and the
// commit-status posts (through the real setCommitStatus, on a fake fetch) are real.

const h = vi.hoisted(() => ({
  head: "",
  message: "a change",
  phases: [] as string[],
  launched: [] as Array<{ runId: string; phase: string; sha?: string }>,
  notes: [] as string[],
  /** Every status post the host received, in order. */
  posts: [] as Array<{ sha: string; context: string; state: string }>,
  /** The host's answer to a status post: an HTTP status, or "network" to fail the request. */
  answer: (_post: { sha: string; context: string; state: string }): number | "network" => 201,
}));

vi.mock("../src/pipeline/service.js", () => ({
  listTestPhases: async () => h.phases,
  resolvePhase: async (_userId: string, _repoUrl: string, _ref: string, phase: string) => ({ ph: { command: "true" }, secrets: {}, gitToken: "t", phase }),
  launchResolved: async (runId: string, _repoUrl: string, _ref: string, r: { phase: string }, sha?: string) => {
    h.launched.push({ runId, phase: r.phase, sha });
  },
}));
vi.mock("../src/forge/github.js", async (original) => ({
  ...(await original<typeof import("../src/forge/github.js")>()),
  getBranchHead: async () => h.head,
  getCommitMessage: async () => h.message,
}));
vi.mock("../src/agent/image-prewarm.js", () => ({ prewarmRepoImage: async () => {} }));
vi.mock("../src/notifications/ntfy.js", () => ({ sendNotification: async (title: string) => { h.notes.push(title); } }));

import * as queries from "../src/db/queries.js";
import { LocalAesCipher, setCipher } from "../src/crypto/cipher.js";
import { config } from "../src/config.js";
import { sweepRepo, type WatchState } from "../src/pipeline/main-watch.js";

const REPO = "https://github.com/example/app";
const USER = "usr_watch";
const KEY = Buffer.alloc(32, 5).toString("base64");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const sweep = () => sweepRepo(REPO, USER);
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
  settle: config.mainWatchSettleSeconds, cap: config.mainWatchMaxParallel,
};

beforeEach(async () => {
  setCipher(new LocalAesCipher(KEY));
  await queries.createUser({ id: USER, email: "watch@example.test" });
  await queries.upsertUserGitCredential(USER, await new LocalAesCipher(KEY).encrypt("token"));
  Object.assign(h, { head: SHA_A, message: "a change", phases: [], launched: [], notes: [], posts: [], answer: () => 201 });
  Object.assign(config, { commitStatus: true, commitStatusRetrySeconds: [0, 0], publicUrl: "", mainWatchSettleSeconds: 0, mainWatchMaxParallel: 0 });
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

afterEach(() => {
  setCipher(null);
  vi.unstubAllGlobals();
  Object.assign(config, {
    commitStatus: saved.commitStatus, commitStatusRetrySeconds: saved.retry, publicUrl: saved.publicUrl,
    mainWatchSettleSeconds: saved.settle, mainWatchMaxParallel: saved.cap,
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
