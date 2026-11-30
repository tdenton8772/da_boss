/**
 * How long a phase may run before its recorder gives up on it. The limit reaches the
 * recorder as PIPELINE_TIMEOUT_MINUTES: the phase's own `timeout_minutes` from the
 * pipeline file where it has one, else the boss's global setting (pod-dispatcher).
 * Kept apart from recorder.ts, which is an entrypoint and runs on import.
 */
import { existsSync } from "node:fs";

export const DEFAULT_PHASE_TIMEOUT_MINUTES = 60;

/** The limit in ms from PIPELINE_TIMEOUT_MINUTES; anything that isn't a positive
 *  number means the default. */
export function phaseTimeoutMs(raw: string | undefined): number {
  const minutes = Number(raw);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_PHASE_TIMEOUT_MINUTES) * 60_000;
}

/** Wait for `file` to exist. False if it still doesn't after `timeoutMs`. */
export async function waitForFile(file: string, timeoutMs: number, pollMs = 1500): Promise<boolean> {
  const start = Date.now();
  while (!existsSync(file)) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return true;
}
