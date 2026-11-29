/**
 * Main watcher — catch a broken main AT MERGE TIME, not at the next victim's
 * branch. PRs merged manually on GitHub bypass da_boss entirely (the #81/#82
 * incident: main sat red on test-elixir for five days and every branch cut from
 * it inherited the failures, blamed on their authors). This watcher polls each
 * active repo's main HEAD; when it moves, it runs the repo's test phases on
 * main and notifies loudly if they fail. State lives in app_settings
 * (`main_watch:<repo>`), so it survives restarts and never double-launches.
 */
import { nanoid } from "nanoid";
import * as queries from "../db/queries.js";
import { getCipher } from "../crypto/cipher.js";
import { getBranchHead, getCommitMessage, setCommitStatus, isRetryableStatus, type CommitState } from "../forge/github.js";
import { resolvePhase, launchResolved, listTestPhases } from "./service.js";
import { sendNotification } from "../notifications/ntfy.js";
import { prewarmRepoImage } from "../agent/image-prewarm.js";
import { config } from "../config.js";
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
    if (queued === 0 && runs.every(isTerminal)) return "conclude";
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

/** Start one phase of `sha` on main. A phase that can't be resolved/launched is
 *  recorded as an `error` run, so the head still concludes (red) instead of
 *  re-launching every sweep. */
async function launchOne(repoUrl: string, userId: string, sha: string, phase: string, token: string): Promise<string> {
  const runId = `run_${nanoid(12)}`;
  await queries.insertPipelineRun({ id: runId, repoUrl, ref: "main", phase, status: "pending", createdByUserId: userId, agentId: null });
  try {
    const r = await resolvePhase(userId, repoUrl, sha, phase);
    await launchResolved(runId, repoUrl, "main", r, sha);
    await postStatus(repoUrl, sha, token, phase, "pending", "running", runId, false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : (err as { message?: string })?.message ?? String(err);
    await queries.updatePipelineRun(runId, { status: "error", log: `main-watch could not launch ${phase} @ ${sha.slice(0, 7)}: ${msg}`, completed: true });
  }
  return runId;
}

/** One repo, one sweep. Separated so a repo that throws (bad credential, GitHub
 *  down) can't take out the other repos' sweep. Exported for tests. */
export async function sweepRepo(repoUrl: string, userId: string): Promise<void> {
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
  const runs = state?.status === "testing"
    ? (await Promise.all(state.runIds.map((id) => queries.getPipelineRun(id)))).flatMap((r) => (r ? [r] : []))
    : [];
  const opts = { settleSeconds: config.mainWatchSettleSeconds, maxParallel: config.mainWatchMaxParallel, now };

  switch (nextWatchAction(head, state, runs, opts)) {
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
      const phases = await listTestPhases(userId, repoUrl, head);
      if (phases.length === 0) {
        await saveState(repoUrl, { sha: head, status: "no-tests", runIds: [], ...owed(state) });
        return;
      }
      const cap = opts.maxParallel > 0 ? opts.maxParallel : phases.length;
      const first = phases.slice(0, cap), queued = phases.slice(cap);
      for (const phase of queued) await postStatus(repoUrl, head, token, phase, "pending", "queued", undefined, false);
      // Save before launching: a crash mid-launch must not re-launch on the next sweep.
      const st: WatchState = { sha: head, status: "testing", runIds: [], queued: [...first, ...queued], ...owed(state) };
      await saveState(repoUrl, st);
      for (const phase of first) {
        st.runIds.push(await launchOne(repoUrl, userId, head, phase, token));
        st.queued = st.queued!.filter((p) => p !== phase);
        await saveState(repoUrl, st);
      }
      logger.info({ repoUrl, head: head.slice(0, 7), phases, queued }, "Main moved — testing it");
      return;
    }
    case "fill": {
      const st = state!;
      const cap = opts.maxParallel > 0 ? opts.maxParallel : Infinity;
      let free = cap - runs.filter((r) => !isTerminal(r)).length;
      while (free-- > 0 && st.queued!.length) {
        const phase = st.queued![0];
        st.queued = st.queued!.slice(1);
        await saveState(repoUrl, st);
        st.runIds.push(await launchOne(repoUrl, userId, st.sha, phase, token));
        await saveState(repoUrl, st);
      }
      return;
    }
    case "conclude": {
      const st = state!;
      const failed = runs.filter((r) => r.status !== "passed");
      const result = failed.length ? "red" : "green";
      // Every phase's final status, tried a few times each. Whatever the host still
      // hasn't taken keeps the head "concluding": later sweeps post it again, so a
      // "pending" never stays on the commit because of one bad answer.
      const notTaken = await postFinalStatuses(repoUrl, token, runs.map((r) => ({ sha: st.sha, runId: r.id, since: now })), now, true);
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

export function stopMainWatch(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
