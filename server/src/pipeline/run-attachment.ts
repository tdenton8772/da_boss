/**
 * Hand a pipeline run's log to an agent as an attached file.
 *
 * An agent's pod can't reach the da_boss API (it talks to da_boss only through
 * Postgres), so an agent told to fix a failed gate couldn't read that gate's log and
 * had to rerun the whole suite to find the failure. Attaching the run puts its log in
 * /work/.daboss/uploads with the other attached files: the worker writes it there before the
 * agent's next turn and names it in that turn's prompt (worker/uploads.ts).
 */
import { nanoid } from "nanoid";
import * as queries from "../db/queries.js";

export const MAX_ATTACHED_RUNS = 5;

export class RunAttachError extends Error {}

/** The file name a run's log gets in /work/.daboss/uploads. */
export function runLogFileName(run: Pick<queries.PipelineRun, "id" | "phase">): string {
  return `pipeline-run-${run.phase}-${run.id}.log`.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** The file's text: what the run was, then its whole log. */
export function runLogFileText(run: queries.PipelineRun): string {
  const header = [
    `# da_boss pipeline run ${run.id}`,
    `# phase: ${run.phase}`,
    `# repo: ${run.repo_url ?? "-"}`,
    `# ref: ${run.git_ref ?? "-"}`,
    `# status: ${run.status}${run.exit_code !== null && run.exit_code !== undefined ? ` (exit ${run.exit_code})` : ""}`,
    `# started: ${run.created_at}${run.completed_at ? `  finished: ${run.completed_at}` : ""}`,
    "",
  ];
  return header.join("\n") + (run.log ?? "");
}

/** The runs to attach, checked: each exists and has its log. Throws before anything
 *  is attached (so a create_agent with a bad run creates no agent). */
export async function loadAttachableRuns(runIds: string[]): Promise<queries.PipelineRun[]> {
  const ids = [...new Set(runIds.map((r) => r.trim().split("/").pop()!).filter(Boolean))];
  if (ids.length > MAX_ATTACHED_RUNS) throw new RunAttachError(`Attach at most ${MAX_ATTACHED_RUNS} runs at once.`);
  const runs: queries.PipelineRun[] = [];
  for (const id of ids) {
    const run = await queries.getPipelineRun(id);
    if (!run) throw new RunAttachError(`No pipeline run '${id}'.`);
    if (!run.log) throw new RunAttachError(`Run ${id} (${run.phase}, ${run.status}) has no log yet: a run's log is recorded when it finishes.`);
    runs.push(run);
  }
  return runs;
}

/** Attach each run's log to `agentId` (a run already attached is left as it is).
 *  Returns the file names, in the order given. */
export async function attachRunLogs(agentId: string, runs: queries.PipelineRun[], actor: string): Promise<string[]> {
  const taken = new Set((await queries.listAgentFiles(agentId)).map((f) => f.name));
  const names: string[] = [];
  for (const run of runs) {
    const name = runLogFileName(run);
    names.push(name);
    if (taken.has(name)) continue;
    const bytes = Buffer.from(runLogFileText(run), "utf8");
    await queries.insertAgentFile({ id: `af_${nanoid(10)}`, agent_id: agentId, name, mime: "text/plain", size: bytes.length, bytes });
    taken.add(name);
    await queries.insertAgentEvent(agentId, "message", {
      role: "system",
      content: `📎 **${actor}** attached the log of ${run.phase} run \`${run.id}\` (${run.status}) — the agent reads it at \`/work/.daboss/uploads/${name}\` on its next turn.`,
    });
  }
  return names;
}
