/**
 * Per-repo deploy approval: the most a repo may do without a person.
 *
 * It lives in da_boss, set by an admin, never in the repo: a `gate:` in
 * .daboss/pipeline.yaml can be removed by anyone who can push the file to main, so
 * the file may only ask for MORE approval than the repo's setting, never less.
 *
 *  - "required" (the default, for every repo with no setting, new ones included):
 *    every phase except the repo's tests (`test`, `test-*`) waits for a person's
 *    approval, whatever its `gate:` says. `on_push` phases don't run, an `after:`
 *    phase runs only after a run a person approved, and an API token can't start a
 *    deploy.
 *  - "not_required": a phase's own `gate:` decides, as before; `on_push` phases run
 *    when main moves.
 *
 * What it can't see: da_boss can't tell from a command what it does. A test phase
 * runs without a person at either setting, so a deploy command placed in a phase
 * named `test-*` on main is not held. The setting holds the phases da_boss can tell
 * apart, and every route that starts one (resolvePhase is the single point).
 */
import * as queries from "../db/queries.js";
import { normalizeGitUrl } from "../utils/git.js";
import { isTestPhase } from "./config.js";

export type DeployApproval = "required" | "not_required";
export const DEPLOY_APPROVALS: readonly DeployApproval[] = ["required", "not_required"];
export const DEFAULT_DEPLOY_APPROVAL: DeployApproval = "required";

/** One key per repository, whatever form its URL was written in (ssh or https,
 *  with or without .git or a trailing slash, any case). */
export function repoKey(repoUrl: string): string {
  return normalizeGitUrl(repoUrl.trim()).replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
}

/** The repo's setting; "required" when an admin hasn't set one (or it can't be read
 *  as a known value: fail closed). */
export async function getDeployApproval(repoUrl: string): Promise<DeployApproval> {
  const row = await queries.getRepoPolicy(repoKey(repoUrl));
  return row && row.deploy_approval === "not_required" ? "not_required" : DEFAULT_DEPLOY_APPROVAL;
}

/** Whether `phase` needs a person's approval on a repo at `approval`, whatever its
 *  own gate says. */
export function personRequired(approval: DeployApproval, phase: string): boolean {
  return approval === "required" && !isTestPhase(phase);
}

/** The sentence that says why a run was held or refused, and who can change it. */
export function approvalRequiredMessage(repoUrl: string, phase: string): string {
  return `'${phase}' needs a person's approval on ${repoUrl}: the repo's deploy approval is 'required' (the default for every repo). ` +
    "Approve the run in da_boss, or an admin can set the repo to 'not_required' in Settings → Deploy approval.";
}

export class RepoPolicyError extends Error {}

/** Set a repo's deploy approval (admin only: the caller checks), audited with the
 *  old and new values. */
export async function setDeployApproval(
  repoUrl: string, approval: string, actor: { userId: string; email?: string | null }, ip: string | null
): Promise<{ repo_key: string; previous: DeployApproval; deploy_approval: DeployApproval }> {
  if (!(DEPLOY_APPROVALS as readonly string[]).includes(approval)) {
    throw new RepoPolicyError(`deploy_approval must be one of ${DEPLOY_APPROVALS.join(", ")}`);
  }
  const key = repoKey(repoUrl);
  if (!/^https:\/\/[^/\s]+\/[^\s]+$/.test(key)) throw new RepoPolicyError("repo_url must be a repository URL (https://host/owner/repo or git@host:owner/repo).");
  const previous = await getDeployApproval(key);
  await queries.upsertRepoPolicy(key, repoUrl.trim(), approval, actor.email ?? actor.userId);
  await queries.insertAuditLog(ip, "repo_policy.set", "repo", key, `deploy_approval ${previous} → ${approval}`, actor.userId);
  return { repo_key: key, previous, deploy_approval: approval as DeployApproval };
}

/** Back to the default ("required"), audited. Returns whether a setting existed. */
export async function clearDeployApproval(repoUrl: string, actor: { userId: string }, ip: string | null): Promise<boolean> {
  const key = repoKey(repoUrl);
  const previous = await getDeployApproval(key);
  const existed = await queries.deleteRepoPolicy(key);
  if (existed) await queries.insertAuditLog(ip, "repo_policy.clear", "repo", key, `deploy_approval ${previous} → ${DEFAULT_DEPLOY_APPROVAL} (default)`, actor.userId);
  return existed;
}

/** Whether an API token limited to `deployRepos` may start a deploy on `repoUrl`.
 *  null/undefined = the token isn't limited (tokens minted before the limit existed). */
export function tokenMayDeploy(deployRepos: string[] | null | undefined, repoUrl: string): boolean {
  if (!deployRepos) return true;
  const key = repoKey(repoUrl);
  return deployRepos.some((r) => repoKey(r) === key);
}
