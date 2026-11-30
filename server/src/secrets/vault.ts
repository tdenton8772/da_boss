/**
 * The secrets vault's write path and its `requires:` check, shared by REST
 * (/api/me/secrets) and the MCP tools. Secrets are per user: a pipeline run gets the
 * secrets of the user it runs as (see resolvePhase). Nothing here returns a value,
 * and no log or audit entry ever contains one.
 */
import * as queries from "../db/queries.js";
import { getCipher } from "../crypto/cipher.js";
import { getFileContents } from "../forge/github.js";
import { parsePipeline, PIPELINE_PATH, TRUSTED_REF, type PipelinePhase } from "../pipeline/config.js";

export const SECRET_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
/** A value larger than this is refused (it rides in a pod Secret as an env var). */
export const MAX_SECRET_BYTES = 64 * 1024;

export class SecretError extends Error {}

/** Where a value came from, as stored and audited: "value" or "k8s:<secret>/<key>". */
export type SecretSource = string;

/** Encrypt and store `value` as the user's secret `name`, and audit it (name and
 *  source only). Returns whether the secret already existed (replaced). */
export async function setUserSecret(
  userId: string, name: string, value: string, source: SecretSource, ip: string | null
): Promise<{ replaced: boolean }> {
  if (!SECRET_NAME_RE.test(name)) throw new SecretError("Invalid secret name: use 1-64 of letters, digits, '.', '_' and '-'.");
  if (!value) throw new SecretError("The value is empty.");
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) throw new SecretError(`The value is over ${MAX_SECRET_BYTES} bytes.`);
  const replaced = Boolean(await queries.getUserSecret(userId, name));
  await queries.upsertUserSecret(userId, name, await getCipher().encrypt(value), source);
  await queries.insertAuditLog(ip, replaced ? "secret.update" : "secret.create", "secret", name, `source=${source}`, userId);
  return { replaced };
}

/** Delete the user's secret `name`, auditing it. Returns whether it existed. */
export async function deleteUserSecretAudited(userId: string, name: string, ip: string | null): Promise<boolean> {
  const deleted = await queries.deleteUserSecret(userId, name);
  if (deleted) await queries.insertAuditLog(ip, "secret.delete", "secret", name, undefined, userId);
  return deleted;
}

export interface PhaseSecretCheck {
  phase: string;
  requires: string[];
  missing: string[];
}

export interface SecretRequirements {
  repo_url: string;
  ref: string;
  /** Whose vault was checked (the caller's). */
  vault_of: string;
  phases: PhaseSecretCheck[];
  /** Every required name the vault lacks, across phases. */
  missing: string[];
  /** The user main-watch launches this repo's test phases as (their vault is the one
   *  those runs read), when the repo is watched. */
  main_watch_runs_as?: string | null;
  notes: string[];
}

/** For `repoUrl`'s pipeline file at `ref`: each phase's `requires`, and which of
 *  them `userId`'s vault doesn't have. `ref` defaults to the trusted ref, whose file
 *  is the one secrets are granted from. */
export async function checkSecretRequirements(
  userId: string, repoUrl: string, ref: string | undefined, gitToken: string
): Promise<SecretRequirements> {
  const at = ref || TRUSTED_REF;
  const yamlText = await getFileContents(repoUrl, PIPELINE_PATH, at, gitToken);
  if (!yamlText) throw new SecretError(`No ${PIPELINE_PATH} at '${at}' in ${repoUrl} (or your git credential can't read it).`);
  let phases: Record<string, PipelinePhase>;
  try { phases = parsePipeline(yamlText).phases; } catch (err) {
    throw new SecretError(`${PIPELINE_PATH} at '${at}' doesn't parse: ${err instanceof Error ? err.message : String(err)}`);
  }
  const have = new Set((await queries.listUserSecrets(userId)).map((s) => s.name));
  const checks: PhaseSecretCheck[] = Object.entries(phases)
    .filter(([, ph]) => ph.requires?.length)
    .map(([phase, ph]) => ({ phase, requires: ph.requires!, missing: ph.requires!.filter((n) => !have.has(n)) }));
  const missing = [...new Set(checks.flatMap((c) => c.missing))].sort();

  const me = await queries.getUserById(userId);
  const watched = (await queries.getWatchedRepos([repoUrl]))[0];
  let mainWatchRunsAs: string | null | undefined;
  if (watched) mainWatchRunsAs = watched.user_id === userId ? me?.email ?? userId : (await queries.getUserById(watched.user_id))?.email ?? watched.user_id;

  const notes = [
    "A run reads the vault of the user it runs as. A phase you run reads yours; main-watch's runs read the vault of main_watch_runs_as.",
    "A phase whose required secret is missing doesn't start: the launch fails with \"Missing required secret '<name>'\" before any run or pod is created (main-watch records that as the phase's error run).",
  ];
  if (at !== TRUSTED_REF) {
    notes.push(`'${at}' is not ${TRUSTED_REF}: a run on it gets secrets only as ${TRUSTED_REF}'s file grants them (branch_secrets, or a person-approved branch deploy). These are the names it will need once this file is on ${TRUSTED_REF}.`);
  }
  if (watched && watched.user_id !== userId) {
    notes.push("main-watch runs this repo as another user: setting a secret in your vault doesn't reach its runs.");
  }
  return {
    repo_url: repoUrl, ref: at, vault_of: me?.email ?? userId, phases: checks, missing,
    ...(mainWatchRunsAs !== undefined ? { main_watch_runs_as: mainWatchRunsAs } : {}),
    notes,
  };
}
