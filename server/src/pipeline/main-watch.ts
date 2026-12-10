/**
 * Main watcher — catch a broken main AT MERGE TIME, not at the next victim's
 * branch. PRs merged manually on GitHub bypass da_boss entirely (the #81/#82
 * incident: main sat red on test-elixir for five days and every branch cut from
 * it inherited the failures, blamed on their authors). This watcher polls each
 * active repo's main HEAD; when it moves, it runs the repo's test phases on
 * main and notifies loudly if they fail. State lives in app_settings
 * (`main_watch:<repo>`), so it survives restarts and never double-launches.
 *
 * Push-triggered phases (`on_push: true`, only on a repo whose deploy approval an
 * admin set to 'not_required'; see pipeline/approval.ts) start with the tests, at
 * the pushed commit: each waits for the test phases it `needs` to pass on that
 * commit, runs one at a time per repo, and is skipped when main has moved on
 * before it starts. Each run's final commit status is posted as it finishes.
 *
 * One sweep per repo at a time: a launch can wait minutes on an image build, and
 * a second sweep reading the half-updated state would launch the same phases
 * again and overwrite the first one's saved run ids. A tick that finds a repo's
 * sweep still going skips that repo.
 */
import { nanoid } from "nanoid";
import * as queries from "../db/queries.js";
import { getCipher } from "../crypto/cipher.js";
import { getBranchHead, getCommitMessage, setCommitStatus, isRetryableStatus, type CommitState } from "../forge/github.js";
import { resolvePhase, launchResolved, listTestPhases, listPushPhases, ensurePhaseImages } from "./service.js";
import { pipelineRunPodExists, isQuotaRefusal } from "../agent/pod-dispatcher.js";
import { sendNotification } from "../notifications/ntfy.js";
import { prewarmRepoImage } from "../agent/image-prewarm.js";
import { config } from "../config.js";
import { normalizeGitUrl } from "../utils/git.js";
import { logger } from "../utils/logger.js";

/** A run's final commit status the host hasn't taken yet (5xx, network error). */
export interface UnpostedStatus {
  sha: string;
  runId: string;
  /** When the run concluded: an entry is given up on once it is a day old. */
  since: number;
}

export interface WatchState {
  sha: string;
  /** "concluding": every run of `sha` is terminal and its result is known (`result`),
   *  but the host hasn't taken every final commit status yet. */
  status: "testing" | "concluding" | "green" | "red" | "no-tests" | "skipped";
  /** The result a "concluding" head becomes once its last final status is posted. */
  result?: "green" | "red";
  /** Final statuses still to post, each sweep, until the host answers 2xx. Kept across
   *  heads: a commit keeps getting its result even after main has moved on. */
  unposted?: UnpostedStatus[];
  runIds: string[];
  /** Phases of `sha` not launched yet (max-parallel cap). */
  queued?: string[];
  /** Runs in `runIds` whose launch hasn't returned yet (it may be waiting on an image
   *  build). Only a sweep launches, one at a time, so an id still here when a sweep
   *  STARTS was left by a process that stopped mid-launch (see recoverInterruptedLaunches). */
  launching?: string[];
  /** The images `sha`'s phases need have been built (or found) once, for all of them. */
  imagesReady?: boolean;
  /** When the namespace quota first refused a launch of `sha`, with none started since. */
  quotaSince?: number;
  /** Push-triggered phases of `sha` not started yet, each with the test phases that must
   *  pass on `sha` first. A sweep moves one to `queued` once it may start. */
  waiting?: Array<{ phase: string; needs: string[] }>;
  /** Runs in `runIds` whose final status the host has taken (posted as each finished). */
  posted?: string[];
  /** A newer head seen while `sha` was testing or settling, and when first seen. */
  nextSha?: string;
  nextSeenAt?: number;
}

export interface WatchOptions {
  /** A new head is launched only after staying put this long. 0 = at first sight. */
  settleSeconds?: number;
  /** At most this many of one head's phases at once. 0 = all at once. */
  maxParallel?: number;
  now?: number;
}

const TERMINAL = ["passed", "failed", "error", "aborted"];

/** A head whose message asks for no CI ("[skip ci]", "[ci skip]", "[no ci]", GitHub's spellings) isn't
 *  tested: e.g. a release's pin commit, which only records image digests of an already-tested parent. */
export function skipsCi(message: string | null | undefined): boolean {
  return /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i.test(message ?? "");
}
const isTerminal = (r: { status: string }) => TERMINAL.includes(r.status);

/** What a sweep should do for one repo — pure, so the launch/wait/notify
 *  transitions are assertable without GitHub or a cluster.
 *  - launch:   test `head` (main moved, or first sight)
 *  - settle:   main moved, but wait for it to stay put (remember it as nextSha)
 *  - fill:     start queued phases of the head under test (a slot freed)
 *  - wait:     the head under test is still going
 *  - conclude: every run of the head under test is terminal
 *  With coalescing (settle or a parallel cap), a head under test is always
 *  concluded before a newer one launches; without it, a move re-launches at once.
 *  A "concluding" head (result known, a final status not posted yet) counts as
 *  concluded here: the sweep re-posts what is owed whatever the action, and a host
 *  that won't take statuses never holds back the next head. */
export function nextWatchAction(
  head: string,
  state: WatchState | null,
  runs: Array<{ status: string }>,
  opts: WatchOptions = {}
): "launch" | "settle" | "fill" | "wait" | "conclude" | "nothing" {
  const settleMs = (opts.settleSeconds ?? 0) * 1000;
  const cap = opts.maxParallel ?? 0;
  const coalesce = settleMs > 0 || cap > 0;
  const now = opts.now ?? Date.now();
  if (state?.status === "testing") {
    if (state.sha !== head && !coalesce) return "launch"; // test the NEW head
    const queued = state.queued?.length ?? 0;
    if (queued === 0 && !state.waiting?.length && runs.every(isTerminal)) return "conclude";
    if (queued > 0 && runs.filter((r) => !isTerminal(r)).length < (cap > 0 ? cap : Infinity)) return "fill";
    return "wait";
  }
  if (!state || state.sha !== head) {
    if (settleMs > 0 && !(state?.nextSha === head && now - (state.nextSeenAt ?? now) >= settleMs)) return "settle";
    return "launch";
  }
  return "nothing"; // already concluded for this sha
}

const stateKey = (repoUrl: string) => `main_watch:${repoUrl}`;

async function getState(repoUrl: string): Promise<WatchState | null> {
  const raw = await queries.getAppSetting(stateKey(repoUrl));
  if (!raw) return null;
  try { return JSON.parse(raw) as WatchState; } catch { return null; }
}

/** The main commit a main-watch run tested, while main-watch still remembers it (the
 *  current head's runs, and runs whose final status is still being posted). Run rows
 *  record only the ref ("main"), so older runs give null. */
export async function watchedShaOfRun(repoUrl: string, runId: string): Promise<string | null> {
  const st = await getState(repoUrl);
  if (!st) return null;
  if (st.runIds.includes(runId)) return st.sha;
  return st.unposted?.find((u) => u.runId === runId)?.sha ?? null;
}

const saveState = (repoUrl: string, st: WatchState) => queries.setAppSetting(stateKey(repoUrl), JSON.stringify(st));

const COMMIT_STATE: Record<string, CommitState> = { passed: "success", failed: "failure", error: "error", aborted: "error" };

/** What became of a status post: taken (2xx), refused (a 4xx: the token can't write
 *  statuses, the commit is unknown — trying again won't change it), or not taken
 *  for now (5xx, network error — worth another try). */
type PostOutcome = "ok" | "refused" | "retry";

/** Post one phase's state on the commit (DABOSS_COMMIT_STATUS=on). Never throws.
 *  A 5xx or network error is tried again in place (config.commitStatusRetrySeconds)
 *  unless `retry` is false; a refusal is logged, not retried. The "pending" posts
 *  at launch get one try: the final status replaces them, and waiting out a
 *  backoff there would hold up the next phase's launch. */
async function postStatus(repoUrl: string, sha: string, token: string, phase: string, state: CommitState, description: string, runId?: string, retry = true): Promise<PostOutcome> {
  if (!config.commitStatus) return "ok";
  const targetUrl = config.publicUrl ? (runId ? `${config.publicUrl}/api/pipeline/runs/${runId}` : config.publicUrl) : undefined;
  const code = await setCommitStatus(repoUrl, sha, token, { state, context: `daboss/${phase}`, description, targetUrl },
    { retryDelaysMs: retry ? config.commitStatusRetrySeconds.map((s) => s * 1000) : [] });
  if (code >= 200 && code < 300) return "ok";
  logger.warn({ repoUrl, sha: sha.slice(0, 7), phase, httpStatus: code }, "main-watch: commit status not set");
  return isRetryableStatus(code) ? "retry" : "refused";
}

/** A final status the host never takes is dropped after this long (and logged). */
const UNPOSTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Post each entry's final status from its stored run; returns the entries the host
 *  still hasn't taken. Once one post has run out of tries the host is taken to be
 *  failing, and the rest get a single try each: one sweep never waits out the
 *  backoff for every phase. */
async function postFinalStatuses(repoUrl: string, token: string, entries: UnpostedStatus[], now: number, retry: boolean): Promise<UnpostedStatus[]> {
  const left: UnpostedStatus[] = [];
  let hostFailing = !retry;
  for (const e of entries) {
    const run = await queries.getPipelineRun(e.runId);
    if (!run) continue; // the row is gone: nothing left to report
    if (now - e.since > UNPOSTED_MAX_AGE_MS) {
      logger.warn({ repoUrl, sha: e.sha.slice(0, 7), phase: run.phase, runId: run.id }, "main-watch: gave up posting a final commit status");
      continue;
    }
    const outcome = await postStatus(repoUrl, e.sha, token, run.phase, COMMIT_STATE[run.status] ?? "error", run.status, run.id, !hostFailing);
    if (outcome === "retry") { left.push(e); hostFailing = true; }
  }
  return left;
}

/** `state` with `unposted` as its statuses still to post. A "concluding" head with
 *  none of its own left becomes its result. */
function withUnposted(state: WatchState, unposted: UnpostedStatus[]): WatchState {
  const { unposted: _old, ...rest } = state;
  const next: WatchState = unposted.length ? { ...rest, unposted } : rest;
  if (next.status === "concluding" && !unposted.some((u) => u.sha === next.sha)) {
    const { result, ...concluded } = next;
    return { ...concluded, status: result ?? "green" };
  }
  return next;
}

/** The statuses a replaced state still owes the host, for the state that replaces it. */
const owed = (prev: WatchState | null): Pick<WatchState, "unposted"> => (prev?.unposted?.length ? { unposted: prev.unposted } : {});

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : (err as { message?: string })?.message ?? String(err);

/** Start `phases` (queued phases of `st.sha`) and save `st` as it goes.
 *  - Each phase leaves the queue and gets its run row and id in the saved state
 *    BEFORE anything slow, so it reads as in flight (not as still queued) to
 *    whatever looks next, however long its launch takes.
 *  - The head's images are built once, for every phase still to run, before the
 *    first pod is created: no later launch waits on a build.
 *  - A phase that can't be resolved or launched becomes an `error` run, so the head
 *    still concludes (red) instead of re-launching every sweep.
 *  - A launch the namespace quota refuses is neither: the phase (and the rest of
 *    the batch, which would be refused too) goes back to the front of the queue
 *    with no run recorded, for a later sweep to start once running pods finish.
 *    Only after config.mainWatchQuotaWaitMinutes of refusals is it an error. */
async function startPhases(repoUrl: string, userId: string, token: string, st: WatchState, phases: string[]): Promise<void> {
  if (phases.length === 0) return;
  const sha = st.sha;
  const insertRun = (id: string, phase: string) =>
    queries.insertPipelineRun({ id, repoUrl, ref: "main", phase, status: "pending", createdByUserId: userId, agentId: null });
  const failRun = (id: string, phase: string, why: string) =>
    queries.updatePipelineRun(id, { status: "error", log: `main-watch could not launch ${phase} @ ${sha.slice(0, 7)}: ${why}`, completed: true });

  const batch = phases.map((phase) => ({ phase, runId: `run_${nanoid(12)}` }));
  for (const b of batch) await insertRun(b.runId, b.phase);
  st.queued = (st.queued ?? []).filter((p) => !phases.includes(p));
  st.runIds.push(...batch.map((b) => b.runId));
  st.launching = [...(st.launching ?? []), ...batch.map((b) => b.runId)];
  await saveState(repoUrl, st);

  let imageErrors: Record<string, string> = {};
  if (!st.imagesReady) {
    try {
      imageErrors = await ensurePhaseImages(repoUrl, sha, "main", [...phases, ...st.queued, ...(st.waiting ?? []).map((w) => w.phase)], token);
      st.imagesReady = true;
    } catch (err) {
      // Couldn't even read the pipeline file: each launch checks its own images, as before.
      logger.warn({ repoUrl, head: sha.slice(0, 7), err: errorText(err) }, "main-watch: images not resolved up front");
    }
    // A queued phase whose image can't be built will never run: record that now.
    for (const phase of st.queued.filter((p) => imageErrors[p])) {
      const runId = `run_${nanoid(12)}`;
      await insertRun(runId, phase);
      await failRun(runId, phase, imageErrors[phase]);
      st.runIds.push(runId);
    }
    st.queued = st.queued.filter((p) => !imageErrors[p]);
    // Likewise a push-triggered phase still waiting: it would launch later with imagesReady set.
    for (const w of (st.waiting ?? []).filter((w) => imageErrors[w.phase])) {
      const runId = `run_${nanoid(12)}`;
      await insertRun(runId, w.phase);
      await failRun(runId, w.phase, imageErrors[w.phase]);
      st.runIds.push(runId);
    }
    if (st.waiting) {
      st.waiting = st.waiting.filter((w) => !imageErrors[w.phase]);
      if (!st.waiting.length) delete st.waiting;
    }
    await saveState(repoUrl, st);
  }

  const quotaWaitMs = config.mainWatchQuotaWaitMinutes * 60_000;
  /** These runs' launches have returned (started, failed, or put off): save that. */
  const settle = async (runIds: string[]) => {
    st.launching = (st.launching ?? []).filter((id) => !runIds.includes(id));
    if (st.launching.length === 0) delete st.launching;
    await saveState(repoUrl, st);
  };
  // A phase of this batch whose image can't be built is its error now, before any
  // launch: a quota refusal below puts the rest of the batch back on the queue, and
  // with imagesReady saved a later launch would skip the image check and start a pod
  // whose image doesn't exist (failing only at the timeout, as "timed out").
  for (const { phase, runId } of batch.filter((b) => imageErrors[b.phase])) {
    await failRun(runId, phase, imageErrors[phase]);
    await settle([runId]);
  }
  const launchable = batch.filter((b) => !imageErrors[b.phase]);
  for (let i = 0; i < launchable.length; i++) {
    const { phase, runId } = launchable[i];
    try {
      const r = await resolvePhase(userId, repoUrl, sha, phase);
      await launchResolved(runId, repoUrl, "main", r, sha, { imagesReady: st.imagesReady === true });
      delete st.quotaSince;
      await postStatus(repoUrl, sha, token, phase, "pending", "running", runId, false);
    } catch (err) {
      if (isQuotaRefusal(err) && Date.now() - (st.quotaSince ?? Date.now()) < quotaWaitMs) {
        const waiting = launchable.slice(i);
        const firstRefusal = st.quotaSince === undefined;
        st.quotaSince ??= Date.now();
        for (const w of waiting) await queries.deleteUnlaunchedPipelineRun(w.runId);
        st.runIds = st.runIds.filter((id) => !waiting.some((w) => w.runId === id));
        st.queued = [...waiting.map((w) => w.phase), ...st.queued];
        await settle(waiting.map((w) => w.runId));
        logger.info({ repoUrl, head: sha.slice(0, 7), phases: waiting.map((w) => w.phase) }, "main-watch: launch refused by the namespace quota; phases stay queued");
        if (firstRefusal) for (const w of waiting) await postStatus(repoUrl, sha, token, w.phase, "pending", "queued", undefined, false);
        return;
      }
      const waited = isQuotaRefusal(err) && st.quotaSince !== undefined
        ? `refused by the namespace quota for ${Math.round((Date.now() - st.quotaSince) / 60_000)} minutes: `
        : "";
      await failRun(runId, phase, waited + errorText(err));
    }
    await settle([runId]);
  }
}

/** Move the head's waiting push-triggered phases on (st is saved by the caller):
 *  - main has moved past the head: not run (an aborted run says why);
 *  - a test phase it needs didn't pass on the head: not run (likewise);
 *  - every one it needs passed, and no other run of the phase is unfinished on the
 *    repo (one at a time): queued, for this sweep to start;
 *  - otherwise it keeps waiting. Returns whether anything changed. */
async function promoteWaiting(repoUrl: string, userId: string, head: string, st: WatchState,
  runs: Array<{ id: string; phase: string; status: string }>): Promise<boolean> {
  if (!st.waiting?.length) return false;
  const still: NonNullable<WatchState["waiting"]> = [];
  let changed = false;
  const notRun = async (phase: string, why: string) => {
    const id = `run_${nanoid(12)}`;
    await queries.insertPipelineRun({ id, repoUrl, ref: "main", phase, status: "pending", createdByUserId: userId, agentId: null });
    await queries.updatePipelineRun(id, { status: "aborted", log: `main-watch did not start ${phase} @ ${st.sha.slice(0, 7)}: ${why}`, completed: true });
    st.runIds.push(id);
    changed = true;
    logger.info({ repoUrl, head: st.sha.slice(0, 7), phase, why }, "main-watch: push phase not started");
  };
  for (const w of st.waiting) {
    if (head !== st.sha) { await notRun(w.phase, `main moved on to ${head.slice(0, 7)} before it started`); continue; }
    const needRuns = w.needs.map((n) => runs.find((r) => r.phase === n));
    const failed = needRuns.find((r) => r && isTerminal(r) && r.status !== "passed");
    if (failed) { await notRun(w.phase, `${failed.phase} ${failed.status} on this commit`); continue; }
    if (needRuns.some((r) => !r || !isTerminal(r))) { still.push(w); continue; }
    if (await queries.getUnfinishedPhaseRun(repoUrl, w.phase, st.runIds)) { still.push(w); continue; }
    st.queued = [...(st.queued ?? []), w.phase];
    changed = true;
  }
  if (still.length) st.waiting = still; else delete st.waiting;
  return changed;
}

/** Post the final status of each of the head's runs that has finished and isn't
 *  posted yet: a short phase's result shows while a long one still runs. One try
 *  each; what the host doesn't take now is posted by a later sweep, or at conclude
 *  (with its retries). Returns whether anything was posted. */
async function postFinishedStatuses(repoUrl: string, token: string, st: WatchState,
  runs: Array<{ id: string; status: string }>, now: number): Promise<boolean> {
  if (!config.commitStatus) return false;
  const due = runs.filter((r) => isTerminal(r) && !(st.posted ?? []).includes(r.id));
  if (!due.length) return false;
  const left = await postFinalStatuses(repoUrl, token, due.map((r) => ({ sha: st.sha, runId: r.id, since: now })), now, false);
  const taken = due.filter((r) => !left.some((l) => l.runId === r.id)).map((r) => r.id);
  if (!taken.length) return false;
  st.posted = [...(st.posted ?? []), ...taken];
  return true;
}

/** Runs still marked as launching when a sweep starts: the process that was launching
 *  them stopped (a restart during an image build, an error part-way). One that has
 *  left "pending", or whose pod exists, did launch and runs its own course. One with
 *  no pod never launched: it is closed as aborted and its phase goes back to the
 *  front of the queue, so a restart re-launches it instead of leaving the head
 *  waiting on a run nothing will ever finish. */
async function recoverInterruptedLaunches(repoUrl: string, st: WatchState): Promise<WatchState> {
  const requeue: string[] = [];
  let runIds = st.runIds;
  for (const id of st.launching ?? []) {
    const run = await queries.getPipelineRun(id);
    if (!run || run.status !== "pending") continue;
    if (await pipelineRunPodExists(id)) continue;
    await queries.updatePipelineRun(id, {
      status: "aborted",
      log: `main-watch: the launch of ${run.phase} @ ${st.sha.slice(0, 7)} was interrupted before its pod was created; the phase was queued again.`,
      completed: true,
    });
    runIds = runIds.filter((r) => r !== id);
    requeue.push(run.phase);
    logger.warn({ repoUrl, head: st.sha.slice(0, 7), phase: run.phase, runId: id }, "main-watch: interrupted launch queued again");
  }
  const { launching: _done, ...rest } = st;
  const next: WatchState = { ...rest, runIds, queued: [...requeue, ...(st.queued ?? [])] };
  await saveState(repoUrl, next);
  return next;
}

/** Repos with a sweep in progress, and when each started. In-process only: this
 *  (and recoverInterruptedLaunches) assumes ONE boss replica runs main-watch. */
const sweeping = new Map<string, number>();
/** A sweep this old is worth a warning each time a tick skips it (a build can take a while; this long is unusual). */
const SLOW_SWEEP_WARN_MS = 60 * 60 * 1000;

/** Sweep one repo unless a sweep of it is still going (a launch can wait minutes on
 *  an image build, far longer than the interval between ticks). Returns whether
 *  this call swept. Exported for tests. */
export async function sweepRepo(repoUrl: string, userId: string): Promise<boolean> {
  const started = sweeping.get(repoUrl);
  if (started !== undefined) {
    if (Date.now() - started > SLOW_SWEEP_WARN_MS) {
      logger.warn({ repoUrl, minutes: Math.round((Date.now() - started) / 60_000) }, "main-watch: a sweep of this repo has been going for a long time; skipping until it returns");
    }
    return false;
  }
  sweeping.set(repoUrl, Date.now());
  try {
    await sweepRepoOnce(repoUrl, userId);
    return true;
  } finally {
    sweeping.delete(repoUrl);
  }
}

/** One repo, one sweep. Separated so a repo that throws (bad credential, GitHub
 *  down) can't take out the other repos' sweep. */
async function sweepRepoOnce(repoUrl: string, userId: string): Promise<void> {
  const cred = await queries.getUserGitCredential(userId);
  if (!cred) return;
  const token = await getCipher().decrypt({ ciphertext: cred.ciphertext, nonce: cred.nonce, keyRef: cred.key_ref });
  const head = await getBranchHead(repoUrl, "main", token);
  if (!head) return; // repo unreachable / no main — nothing to conclude

  let state = await getState(repoUrl);
  const now = Date.now();
  // Final statuses the host didn't take on an earlier sweep: post them again from
  // the stored runs (one try each; the next sweep is the retry).
  if (state?.unposted?.length) {
    const before = state;
    state = withUnposted(before, await postFinalStatuses(repoUrl, token, before.unposted!, now, false));
    await saveState(repoUrl, state);
    if (before.status === "concluding" && state.status !== "concluding") {
      logger.info({ repoUrl, head: state.sha.slice(0, 7), status: state.status }, "Main test concluded (final statuses posted)");
    }
  }
  // Remember a newer head (and when it first showed) — the settle clock.
  if (state && state.sha !== head && state.nextSha !== head) {
    state = { ...state, nextSha: head, nextSeenAt: now };
    await saveState(repoUrl, state);
  }
  if (state?.status === "testing" && state.launching?.length) state = await recoverInterruptedLaunches(repoUrl, state);
  const loadRuns = async () => state?.status === "testing"
    ? (await Promise.all(state.runIds.map((id) => queries.getPipelineRun(id)))).flatMap((r) => (r ? [r] : []))
    : [];
  let runs = await loadRuns();
  if (state?.status === "testing" && await promoteWaiting(repoUrl, userId, head, state, runs)) {
    await saveState(repoUrl, state);
    runs = await loadRuns();
  }
  const opts = { settleSeconds: config.mainWatchSettleSeconds, maxParallel: config.mainWatchMaxParallel, now };
  const action = nextWatchAction(head, state, runs, opts);
  // Runs of the head that finished: their statuses now, not when the slowest phase is done
  // (a sweep that concludes posts them itself, with retries).
  if (state?.status === "testing" && action !== "conclude" && await postFinishedStatuses(repoUrl, token, state, runs, now)) {
    await saveState(repoUrl, state);
  }

  switch (action) {
    case "settle":
      if (!state) await saveState(repoUrl, { sha: "", status: "green", runIds: [], nextSha: head, nextSeenAt: now });
      return;
    case "launch": {
      if (skipsCi(await getCommitMessage(repoUrl, head, token))) {
        await saveState(repoUrl, { sha: head, status: "skipped", runIds: [], ...owed(state) });
        logger.info({ repoUrl, head: head.slice(0, 7) }, "Main moved to a [skip ci] commit — not testing it");
        return;
      }
      // main moved — maybe the repo's agent.Dockerfile or a lockfile it bakes did
      // too. Build the new toolchain image now, not when the next agent waits on it.
      void prewarmRepoImage(repoUrl, userId);
      const tests = await listTestPhases(userId, repoUrl, head);
      // Push-triggered phases: only on a repo whose deploy approval allows them (listPushPhases
      // returns none otherwise). Each waits its turn: see promoteWaiting.
      const push = await listPushPhases(userId, repoUrl, head);
      if (tests.length === 0 && push.length === 0) {
        await saveState(repoUrl, { sha: head, status: "no-tests", runIds: [], ...owed(state) });
        return;
      }
      const st: WatchState = { sha: head, status: "testing", runIds: [], queued: [...tests], ...(push.length ? { waiting: push } : {}), ...owed(state) };
      await promoteWaiting(repoUrl, userId, head, st, []);
      const phases = st.queued!;
      const cap = opts.maxParallel > 0 ? opts.maxParallel : phases.length;
      const first = phases.slice(0, cap), queued = phases.slice(cap);
      for (const phase of queued) await postStatus(repoUrl, head, token, phase, "pending", "queued", undefined, false);
      for (const w of st.waiting ?? []) await postStatus(repoUrl, head, token, w.phase, "pending", w.needs.length ? `waiting for ${w.needs.join(", ")}` : "waiting", undefined, false);
      await startPhases(repoUrl, userId, token, st, first);
      logger.info({ repoUrl, head: head.slice(0, 7), phases: tests, push: push.map((p) => p.phase), queued }, "Main moved — testing it");
      return;
    }
    case "fill": {
      const st = state!;
      const cap = opts.maxParallel > 0 ? opts.maxParallel : Infinity;
      const free = cap - runs.filter((r) => !isTerminal(r)).length;
      await startPhases(repoUrl, userId, token, st, st.queued!.slice(0, free));
      return;
    }
    case "conclude": {
      const st = state!;
      const failed = runs.filter((r) => r.status !== "passed");
      const result = failed.length ? "red" : "green";
      // Every phase's final status, tried a few times each. Whatever the host still
      // hasn't taken keeps the head "concluding": later sweeps post it again, so a
      // "pending" never stays on the commit because of one bad answer.
      const notTaken = await postFinalStatuses(repoUrl, token,
        runs.filter((r) => !(st.posted ?? []).includes(r.id)).map((r) => ({ sha: st.sha, runId: r.id, since: now })), now, true);
      const concluded = withUnposted(
        { sha: st.sha, status: "concluding", result, runIds: st.runIds, ...(st.nextSha && st.nextSha !== st.sha ? { nextSha: st.nextSha, nextSeenAt: st.nextSeenAt } : {}) },
        [...(st.unposted ?? []), ...notTaken]
      );
      await saveState(repoUrl, concluded);
      logger.info({ repoUrl, head: st.sha.slice(0, 7), status: result, statusesNotPosted: notTaken.length }, "Main test concluded");
      if (failed.length) {
        await sendNotification(
          `🔴 main is RED: ${repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//, "").replace(/\.git$/, "")}`,
          `${failed.map((f) => f.phase).join(", ")} failed on main @ ${st.sha.slice(0, 7)} — a merge broke it. Branches cut from main will inherit these failures.`,
          "high"
        ).catch(() => {});
      }
      return;
    }
    case "wait":
    case "nothing":
      return;
  }
}

/** Repos worth watching: any repo an agent has worked in, attributed to its most
 *  recent owner that still has a git credential (their token reads the repo). */
export async function sweepAllRepos(): Promise<void> {
  const repos = await queries.getWatchedRepos(config.mainWatchRepos);
  for (const { repo_url, user_id } of repos) {
    try {
      await sweepRepo(repo_url, user_id);
    } catch (err) {
      logger.warn({ repoUrl: repo_url, err: err instanceof Error ? err.message : String(err) }, "main-watch sweep failed for repo");
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Start the periodic watcher. Pod mode only — pipeline runners are pods. */
export function startMainWatch(): void {
  if (timer || config.agentExecution !== "pod") return;
  timer = setInterval(() => { void sweepAllRepos(); }, config.mainWatchIntervalSeconds * 1000);
  logger.info({ intervalSeconds: config.mainWatchIntervalSeconds }, "Main watcher started");
}

/** A run on main finished: sweep its repo now rather than at the next tick, so its
 *  status is posted and a phase waiting on it starts without waiting out the interval.
 *  Does nothing unless the watcher runs, or while the repo is mid-sweep (that sweep, or
 *  the next tick, sees the run). Never throws. */
export async function nudgeMainWatch(repoUrl: string): Promise<void> {
  if (!timer) return;
  try {
    const key = normalizeGitUrl(repoUrl).replace(/\.git$/, "");
    const watched = (await queries.getWatchedRepos(config.mainWatchRepos)).find((r) => r.repo_url === key);
    if (watched) await sweepRepo(watched.repo_url, watched.user_id);
  } catch (err) {
    logger.warn({ repoUrl, err: errorText(err) }, "main-watch: sweep after a finished run failed");
  }
}

export function stopMainWatch(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
