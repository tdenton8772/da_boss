import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

/**
 * Files a human attached to an agent (the UI / create form / message box) reach
 * the agent in TWO steps, both needed: the worker writes them to /work/.daboss/uploads
 * before the turn starts, and the turn's prompt says they're there. Writing them
 * alone isn't enough — an agent never looks in a directory it wasn't told about.
 */
/** Where attached files are written: under .daboss/, da_boss's own corner of the
 *  checkout, and git-excluded (POD_GIT_EXCLUDES) so the worker's auto-commit never
 *  sweeps them into the agent's branch. Not a top-level uploads/: a repo may track
 *  one of its own, and excluding it would hide the agent's real changes there. */
export const UPLOADS_SUBDIR = ".daboss/uploads";
export const UPLOADS_DIR = `/work/${UPLOADS_SUBDIR}`;
export const uploadsDir = (workDir: string) => `${workDir}/${UPLOADS_SUBDIR}`;

/** Pod-local files inside the checkout that must never be committed: the pipeline
 *  recorder's scratch and the attached files. Written to .git/info/exclude (repo-
 *  local; tracked files such as .daboss/pipeline.yaml are untouched). */
export const POD_GIT_EXCLUDES = [".daboss/log", ".daboss/exit", ".daboss/artifact", `/${UPLOADS_SUBDIR}/`];

/** `existing` exclude-file text with any missing POD_GIT_EXCLUDES lines appended
 *  (unchanged when all are there, so calling it before every commit adds nothing). */
export function withPodExcludes(existing: string): string {
  const have = new Set(existing.split("\n").map((l) => l.trim()));
  const missing = POD_GIT_EXCLUDES.filter((l) => !have.has(l));
  if (!missing.length) return existing;
  return `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`;
}

/** Of the files on disk, the ones this pod hasn't told the agent about yet. */
export function unannounced(written: string[], announced: Set<string>): string[] {
  return written.filter((n) => !announced.has(n));
}

/** The note appended to a turn's prompt for newly attached files ("" if none). */
export function attachmentNote(names: string[], dir = UPLOADS_DIR): string {
  if (!names.length) return "";
  const list = names.map((n) => `- ${dir}/${n}`).join("\n");
  return (
    `\n\n[da_boss] The human attached ${names.length === 1 ? "a file" : `${names.length} files`} for this task:\n${list}\n` +
    `Read ${names.length === 1 ? "it" : "them"} (the Read tool shows images) before you continue.`
  );
}

/** Keep pod-local files (recorder scratch, attached files) out of every commit:
 *  repo-local .git/info/exclude, idempotent. Best-effort; a no-op outside a checkout. */
export async function ensurePodExcludes(workDir: string): Promise<void> {
  if (!existsSync(`${workDir}/.git`)) return; // not a checkout: never create a .git
  const path = `${workDir}/.git/info/exclude`;
  try {
    const existing = await readFile(path, "utf8").catch(() => "");
    const next = withPodExcludes(existing);
    if (next !== existing) {
      await mkdir(`${workDir}/.git/info`, { recursive: true });
      await writeFile(path, next, "utf8");
    }
  } catch { /* not a git checkout (yet) */ }
}
