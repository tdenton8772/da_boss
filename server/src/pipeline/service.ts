/**
 * Pipeline service — resolve a phase (config + secrets + guardrails) and launch a
 * run. Shared by the API, the auto-chain, and the approval flow so there's one
 * path. Throws { status, message } for HTTP callers.
 */
import { nanoid } from "nanoid";
import * as queries from "../db/queries.js";
import { getCipher } from "../crypto/cipher.js";
import { getFileContents, getRepoAccess } from "../forge/github.js";
import { launchPipelineRunner } from "../agent/pod-dispatcher.js";
import { ensurePipelineImages, imagesToEnsure } from "../agent/image-builder.js";
import { parsePipeline, PIPELINE_PATH, isTestPhase, applyTrustedPolicy, TRUSTED_REF, type PipelinePhase } from "./config.js";
import { produceReview } from "./review.js";
import { getDeployApproval, personRequired, approvalRequiredMessage, type DeployApproval } from "./approval.js";
import { logger } from "../utils/logger.js";
import type { AgentRecord } from "../types/agent.js";

export const secretEnvName = (n: string): string => n.toUpperCase().replace(/[^A-Z0-9]/g, "_");

export interface ResolvedPhase {
  /** The phase's name in the pipeline file. */
  phase?: string;
  /** As it may run here: `gate` is "human" when the file asks for a person OR the
   *  repo's deploy approval requires one (heldBy says which). */
  ph: PipelinePhase;
  /** Why this run needs a person, if it does: the repo's setting, or the file's gate. */
  heldBy?: "repo" | "file" | null;
  /** The repo's deploy approval when it was resolved. */
  approval?: DeployApproval;
  secrets: Record<string, string>;
  gitToken: string;
  /** Latest passed artifact of the phase named by `artifact_from`, if declared —
   *  delivered to the command as the $DABOSS_SEED file. */
  seedArtifact?: string;
}

// The seed rides in the pod's ephemeral k8s Secret (etcd caps secrets at ~1MiB
// total) — a snapshot phase must keep its artifact under this.
export const MAX_SEED_BYTES = 900_000;

export async function resolvePhase(
  userId: string,
  repoUrl: string,
  ref: string | undefined,
  phaseName: string,
  opts?: { allowAnyRef?: boolean }
): Promise<ResolvedPhase> {
  const gitCred = await queries.getUserGitCredential(userId);
  if (!gitCred) throw { status: 400, message: "Add a git credential first (needed to read the repo)." };
  const gitToken = await getCipher().decrypt({ ciphertext: gitCred.ciphertext, nonce: gitCred.nonce, keyRef: gitCred.key_ref });
  const yamlText = await getFileContents(repoUrl, PIPELINE_PATH, ref, gitToken);
  if (!yamlText) {
    // A 404 on the file read is ambiguous — the repo may just not have the file,
    // OR the token can't see the repo (GitHub 404s private repos you lack access
    // to) or the call failed transiently. Probe repo access to say which.
    const access = await getRepoAccess(repoUrl, gitToken);
    if (!access.ok) {
      throw { status: 400, message: access.status === 404 || access.status === 401 || access.status === 403
        ? `Can't read ${repoUrl} with your git credential (HTTP ${access.status}) — check the token has access to this repo, then retry.`
        : `Couldn't reach GitHub for ${repoUrl} (HTTP ${access.status || "network error"}) — transient; retry.` };
    }
    throw { status: 400, message: `No ${PIPELINE_PATH} at '${ref ?? "default"}' in ${repoUrl}. Add the pipeline file on that ref.` };
  }
  const pipeline = parsePipeline(yamlText);
  const branchPh = pipeline.phases[phaseName];
  if (!branchPh) throw { status: 404, message: `No phase '${phaseName}'. Available: ${Object.keys(pipeline.phases).join(", ")}` };
  // Privileges come from TRUSTED_REF's pipeline file, never the branch's (applyTrustedPolicy).
  let trustedPh: PipelinePhase | undefined;
  if (ref !== undefined && ref !== TRUSTED_REF) {
    const trustedYaml = await getFileContents(repoUrl, PIPELINE_PATH, TRUSTED_REF, gitToken);
    trustedPh = trustedYaml ? parsePipeline(trustedYaml).phases[phaseName] : undefined;
  }
  // allowAnyRef is only passed by a person's explicit "run this branch" action (deployAgentBranch).
  let ph = applyTrustedPolicy(branchPh, trustedPh, ref, { personApprovedBranch: opts?.allowAnyRef === true });
  // The repo's deploy approval (set in da_boss, not the repo) can only ADD a gate: on a
  // repo at 'required', every phase but its tests waits for a person, whatever the file says.
  const approval = await getDeployApproval(repoUrl);
  const heldBy: ResolvedPhase["heldBy"] = ph.gate === "human" ? "file" : personRequired(approval, phaseName) ? "repo" : null;
  if (heldBy === "repo") ph = { ...ph, gate: "human" };
  if (ph.only_ref && ref !== ph.only_ref && !opts?.allowAnyRef) {
    throw { status: 400, message: `Phase '${phaseName}' may only run on '${ph.only_ref}' (got '${ref ?? "default"}'). Deploy from the trusted ref, not a PR branch.` };
  }
  const secrets: Record<string, string> = {};
  for (const nm of ph.requires || []) {
    const s = await queries.getUserSecret(userId, nm);
    if (!s) throw { status: 400, message: `Missing required secret '${nm}' — add it in Settings.` };
    secrets[secretEnvName(nm)] = await getCipher().decrypt({ ciphertext: s.ciphertext, nonce: s.nonce, keyRef: s.key_ref });
  }
  let seedArtifact: string | undefined;
  if (ph.artifact_from) {
    const latest = await queries.getLatestPassedArtifact(repoUrl, ph.artifact_from);
    if (!latest) {
      throw { status: 400, message: `Phase '${phaseName}' needs an artifact from '${ph.artifact_from}', but that phase has no passed run yet — run it once first.` };
    }
    if (Buffer.byteLength(latest.artifact, "utf8") > MAX_SEED_BYTES) {
      throw { status: 400, message: `'${ph.artifact_from}' artifact exceeds ${MAX_SEED_BYTES} bytes — too large to inject as a seed. Shrink the snapshot.` };
    }
    seedArtifact = latest.artifact;
  }
  return { phase: phaseName, ph, secrets, gitToken, seedArtifact, heldBy, approval };
}

/** Why `r` can't run without a person, or null if it can. */
export function heldMessage(repoUrl: string, r: ResolvedPhase): string | null {
  if (r.ph.gate !== "human") return null;
  const phase = r.phase ?? "this phase";
  return r.heldBy === "repo"
    ? approvalRequiredMessage(repoUrl, phase)
    : `'${phase}' has gate: human in ${PIPELINE_PATH}: it runs only when a person approves it.`;
}

export async function launchResolved(
  runId: string, repoUrl: string, ref: string | undefined, r: ResolvedPhase, sha?: string,
  opts?: { imagesReady?: boolean; approvedBy?: string }
): Promise<void> {
  // The one check every launch passes: a phase that needs a person (its file's gate, or
  // the repo's deploy approval) starts only with a person's approval in hand. The
  // approve click, a person's branch deploy, and an `after:` phase riding on an approved
  // run pass approvedBy; nothing else can.
  const held = heldMessage(repoUrl, r);
  if (held && !opts?.approvedBy) throw { status: 403, message: held };
  // Build any toolchain images the phase declares a `build:` for, if they're missing
  // from the registry (kaniko); reuse them if present. Keeps image definitions in the
  // repo and self-bootstraps a fresh registry. A build failure fails the launch — the
  // phase can't run without its image. A caller that already did this for the whole
  // commit (ensurePhaseImages) passes imagesReady, so no launch waits on a build.
  if (!opts?.imagesReady) {
    await ensurePipelineImages(r.ph, {
      repoUrl, ref, gitToken: r.gitToken,
      onProgress: (msg) => logger.info({ runId, msg }, "pipeline image build"),
    });
  }
  await launchPipelineRunner({
    runId, repoUrl, ref, sha: sha ?? null, command: r.ph.command, image: r.ph.image ?? null,
    params: r.ph.params || {}, secrets: r.secrets, gitToken: r.gitToken,
    services: r.ph.services, serviceAccount: r.ph.service_account, size: r.ph.size ?? null,
    timeoutMinutes: r.ph.timeout_minutes ?? null,
    seedArtifact: r.seedArtifact,
  });
}

/** Build (or find) the images that `phaseNames` declare a `build:` for in the pipeline
 *  file at `fileRef`, each distinct image ONCE, before any of the phases launches.
 *  The builds use `buildRef`, like a launch's own. Returns phase name → why its image
 *  could not be built, for the phases that can't run; a phase the file doesn't have
 *  (or a file that can't be read or parsed) is left for its launch to report. */
export async function ensurePhaseImages(
  repoUrl: string, fileRef: string | undefined, buildRef: string | undefined, phaseNames: string[], gitToken: string
): Promise<Record<string, string>> {
  const failed: Record<string, string> = {};
  const yamlText = await getFileContents(repoUrl, PIPELINE_PATH, fileRef, gitToken);
  if (!yamlText) return failed;
  let phases: Record<string, PipelinePhase>;
  try { phases = parsePipeline(yamlText).phases; } catch { return failed; }
  const outcome = new Map<string, string | null>(); // image → build error (null = it exists)
  for (const name of phaseNames) {
    for (const { image, build } of phases[name] ? imagesToEnsure(phases[name]) : []) {
      if (!outcome.has(image)) {
        try {
          await ensurePipelineImages({ image, build }, {
            repoUrl, ref: buildRef, gitToken,
            onProgress: (msg) => logger.info({ repoUrl, image, msg }, "pipeline image build"),
          });
          outcome.set(image, null);
        } catch (err) {
          outcome.set(image, err instanceof Error ? err.message : String(err));
        }
      }
      const error = outcome.get(image);
      if (error && !failed[name]) failed[name] = `image ${image} could not be built: ${error}`;
    }
  }
  return failed;
}

/** Resolve + create the run + launch (or, for gate:human, produce a review and
 *  wait for approval). Returns the runId and whether it's gated. */
export async function runPhase(opts: {
  userId: string;
  repoUrl: string;
  ref?: string;
  phaseName: string;
  agentId?: string | null;
  landOnPass?: boolean;
  /** For a gated (deploy) run: skip the immediate review. The caller runs the
   *  pre-deploy test gate first and triggers produceReview when it's done. */
  deferReview?: boolean;
}): Promise<{ runId: string; gated: boolean }> {
  const r = await resolvePhase(opts.userId, opts.repoUrl, opts.ref, opts.phaseName);
  const gated = r.ph.gate === "human";
  // Dedup a human-gated deploy: if one is already open for this repo+ref, return
  // it instead of stacking a second card (only the auto-propose path guarded before,
  // so a manual trigger could create a duplicate). Idempotent for all callers.
  if (gated) {
    const existing = await queries.getActiveDeployRun(opts.repoUrl, opts.ref || "main");
    if (existing) return { runId: existing.id, gated: true };
  }
  const runId = `run_${nanoid(12)}`;
  await queries.insertPipelineRun({
    id: runId, repoUrl: opts.repoUrl, ref: opts.ref || null, phase: opts.phaseName,
    status: gated ? "pending_review" : "pending", createdByUserId: opts.userId, agentId: opts.agentId ?? null,
    landOnPass: opts.landOnPass ?? false,
  });
  if (gated) { if (!opts.deferReview) void produceReview(runId).catch(() => {}); }
  else await launchResolved(runId, opts.repoUrl, opts.ref, r);
  return { runId, gated };
}

/** Pre-deploy test gate: run the repo's test phase(s) on `main` itself, each tagged
 *  with the deploy run id, so the completion listener triggers the deploy review
 *  once they all finish (with the results in hand). This catches breakage from
 *  interactions with anything merged since a change's land retest. Returns the
 *  phases started — empty if the repo declares no test phase (review runs now). */
export async function runDeployGateTests(userId: string, repoUrl: string, deployRunId: string): Promise<string[]> {
  const phases = await listTestPhases(userId, repoUrl, "main");
  const started: string[] = [];
  for (const phase of phases) {
    const r = await resolvePhase(userId, repoUrl, "main", phase);
    const runId = `run_${nanoid(12)}`;
    await queries.insertPipelineRun({
      id: runId, repoUrl, ref: "main", phase, status: "pending",
      createdByUserId: userId, agentId: null, deployGateRunId: deployRunId,
    });
    await launchResolved(runId, repoUrl, "main", r);
    started.push(phase);
  }
  return started;
}

/** Run a repo phase (default 'test') for an agent's branch, linked to it so the
 *  completion listener gates its PR + triggers the report-back review. With
 *  landOnPass, the completion listener merges the PR on green instead (land gate). */
export async function runPhaseForAgent(
  agent: AgentRecord,
  phaseName: string,
  opts?: { landOnPass?: boolean }
): Promise<string> {
  if (!agent.repo_url || !agent.branch) throw { status: 400, message: "Agent has no repo/branch to test" };
  if (!agent.created_by_user_id) throw { status: 400, message: "Agent has no owner" };
  const landOnPass = opts?.landOnPass ?? false;
  const { runId, gated } = await runPhase({
    userId: agent.created_by_user_id, repoUrl: agent.repo_url, ref: agent.branch, phaseName, agentId: agent.id,
    landOnPass,
  });
  await queries.insertAgentEvent(agent.id, "message", {
    role: "system",
    content: landOnPass
      ? `⏳ Landing PR${agent.pr_number ? ` #${agent.pr_number}` : ""}: rebased on main, re-running \`${phaseName}\` before merge…`
      : `🧪 Running \`${phaseName}\` phase on \`${agent.branch}\`${gated ? " (awaiting approval)" : ""} — result will gate PR${agent.pr_number ? ` #${agent.pr_number}` : ""}.`,
  });
  return runId;
}

/** The repo's PR-gating test phases (test, test-*) on a given ref. Empty if the
 *  repo has no pipeline / no test phases. Reads the config once. */
export async function listTestPhases(userId: string, repoUrl: string, ref: string | undefined): Promise<string[]> {
  const gitCred = await queries.getUserGitCredential(userId);
  if (!gitCred) return [];
  const gitToken = await getCipher().decrypt({ ciphertext: gitCred.ciphertext, nonce: gitCred.nonce, keyRef: gitCred.key_ref });
  const yamlText = await getFileContents(repoUrl, PIPELINE_PATH, ref, gitToken);
  if (!yamlText) return [];
  const pipeline = parsePipeline(yamlText);
  return Object.keys(pipeline.phases).filter(isTestPhase);
}

/** The phases main-watch may start on a push (`on_push: true` in the pipeline file at
 *  `ref`), each with the test phases it waits for. Empty when the repo's deploy approval
 *  is 'required': the file can't grant itself that. */
export async function listPushPhases(userId: string, repoUrl: string, ref: string | undefined): Promise<Array<{ phase: string; needs: string[] }>> {
  if ((await getDeployApproval(repoUrl)) !== "not_required") return [];
  const gitCred = await queries.getUserGitCredential(userId);
  if (!gitCred) return [];
  const gitToken = await getCipher().decrypt({ ciphertext: gitCred.ciphertext, nonce: gitCred.nonce, keyRef: gitCred.key_ref });
  const yamlText = await getFileContents(repoUrl, PIPELINE_PATH, ref, gitToken);
  if (!yamlText) return [];
  return Object.entries(parsePipeline(yamlText).phases)
    .filter(([, ph]) => ph.on_push)
    .map(([phase, ph]) => ({ phase, needs: ph.needs ?? [] }));
}

/** Run ALL of the repo's test phases for an agent's branch (each a linked run) so
 *  every suite gates the PR. The completion listener aggregates: the PR is gated
 *  green / landed only when every test phase passed. Throws {status:404} if the
 *  repo declares no test phase. Returns the runs it started. */
export async function runTestPhasesForAgent(
  agent: AgentRecord,
  opts?: { landOnPass?: boolean }
): Promise<Array<{ phase: string; runId: string }>> {
  if (!agent.repo_url || !agent.branch) throw { status: 400, message: "Agent has no repo/branch to test" };
  if (!agent.created_by_user_id) throw { status: 400, message: "Agent has no owner" };
  const phases = await listTestPhases(agent.created_by_user_id, agent.repo_url, agent.branch);
  if (phases.length === 0) throw { status: 404, message: "The repo declares no test phase." };
  const out: Array<{ phase: string; runId: string }> = [];
  for (const phase of phases) {
    out.push({ phase, runId: await runPhaseForAgent(agent, phase, opts) });
  }
  return out;
}

/** Phases that run by themselves after `phase` passed on TRUSTED_REF (`after: <phase>` in TRUSTED_REF's
 *  pipeline file), started as the same user on the same ref. Not gated: the passed run's own approval
 *  covers them (e.g. a store deploy you approved also refreshes the downloadable build). Returns the runs
 *  started; a phase that can't be resolved is logged and skipped. */
export async function runPhasesAfter(run: { id: string; phase: string; repo_url: string | null; git_ref: string | null;
  created_by_user_id: string | null; status: string; approved_by?: string | null }): Promise<Array<{ phase: string; runId: string }>> {
  if (run.status !== "passed" || !run.repo_url || !run.created_by_user_id) return [];
  if ((run.git_ref || TRUSTED_REF) !== TRUSTED_REF) return [];
  const gitCred = await queries.getUserGitCredential(run.created_by_user_id);
  if (!gitCred) return [];
  const gitToken = await getCipher().decrypt({ ciphertext: gitCred.ciphertext, nonce: gitCred.nonce, keyRef: gitCred.key_ref });
  const yamlText = await getFileContents(run.repo_url, PIPELINE_PATH, TRUSTED_REF, gitToken);
  if (!yamlText) return [];
  const names = Object.entries(parsePipeline(yamlText).phases).filter(([, ph]) => ph.after === run.phase).map(([n]) => n);
  const started: Array<{ phase: string; runId: string }> = [];
  for (const name of names) {
    try {
      const r = await resolvePhase(run.created_by_user_id, run.repo_url, TRUSTED_REF, name);
      // A phase that needs a person rides on its trigger's approval, and only on one: after a
      // run nobody approved (a test, or any ungated phase) it doesn't start.
      const held = heldMessage(run.repo_url, r);
      if (held && !run.approved_by) {
        logger.warn({ after: run.id, phase: name, reason: held }, "pipeline: after-phase not started: needs a person, and its trigger had no approval");
        continue;
      }
      const runId = `run_${nanoid(12)}`;
      await queries.insertPipelineRun({ id: runId, repoUrl: run.repo_url, ref: TRUSTED_REF, phase: name, status: "pending",
        createdByUserId: run.created_by_user_id, agentId: null });
      await queries.updatePipelineRun(runId, { log: `Started after ${run.phase} run ${run.id} passed (after: ${run.phase})${run.approved_by ? `, approved by ${run.approved_by}` : ""}` });
      await launchResolved(runId, run.repo_url, TRUSTED_REF, r, undefined, run.approved_by ? { approvedBy: run.approved_by } : undefined);
      started.push({ phase: name, runId });
      logger.info({ after: run.id, phase: name, runId }, "pipeline: phase started after its trigger passed");
    } catch (err) {
      logger.warn({ after: run.id, phase: name, err: err instanceof Error ? err.message : (err as { message?: string })?.message || String(err) },
        "pipeline: after-phase could not start");
    }
  }
  return started;
}
