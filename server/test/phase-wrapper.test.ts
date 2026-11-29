import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The recorder learns a phase is over from one thing: the exit file. So whatever the
// phase command does to its own shell, the wrapper around it must still write that
// file. These run the real wrapper under a real `sh`.

const k = vi.hoisted(() => ({ created: [] as Array<Record<string, any>> }));
vi.mock("@kubernetes/client-node", () => {
  const core = {
    createNamespacedPod: async ({ body }: { body: any }) => { k.created.push(body); },
    createNamespacedSecret: async () => {},
    deleteNamespacedSecret: async () => {},
  };
  class CoreV1Api {}
  class KubeConfig {
    loadFromCluster() {}
    makeApiClient() { return core; }
  }
  return { KubeConfig, CoreV1Api };
});

const { phaseWrapperCommand, launchPipelineRunner } = await import("../src/agent/pod-dispatcher.js");
const { detachedDeployCommand } = await import("../src/pipeline/deploy-agent.js");

const run = promisify(execFile);
let dir = "";
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "phase-wrapper-")); k.created = []; });
afterEach(async () => { await rm(dir, { recursive: true }); });

/** Run a phase command the way the task container does; what the recorder then finds. */
async function runPhase(command: string): Promise<{ exit: string | null; log: string; wrapperFailed: boolean }> {
  const out = path.join(dir, "out");
  const [cmd, ...args] = phaseWrapperCommand(command, out);
  const wrapperFailed = await run(cmd, args, { cwd: dir }).then(() => false, () => true);
  return {
    exit: existsSync(`${out}/exit`) ? (await readFile(`${out}/exit`, "utf8")).trim() : null,
    log: existsSync(`${out}/log`) ? await readFile(`${out}/log`, "utf8") : "",
    wrapperFailed,
  };
}

describe("the phase wrapper always writes the exit file", () => {
  it("records a plain pass and a plain failure", async () => {
    expect((await runPhase("true")).exit).toBe("0");
    expect((await runPhase("false")).exit).toBe("1");
  });

  it("a command that calls `exit` has that status recorded (it used to leave the wrapper with no exit file)", async () => {
    const r = await runPhase("echo before; exit 3; echo after");
    expect(r.exit).toBe("3");
    expect(r.log).toBe("before\n");
    expect(r.wrapperFailed).toBe(false);
    expect((await runPhase("make_sure || exit 0")).exit).toBe("0");
  });

  it("`set -e` stops the command at the first failure and that status is recorded", async () => {
    const r = await runPhase("set -e; false; echo unreachable");
    expect(r.exit).toBe("1");
    expect(r.log).not.toContain("unreachable");
  });

  it("`exec` replaces the command's shell, not the wrapper", async () => {
    expect((await runPhase("exec sh -c 'exit 7'")).exit).toBe("7");
  });

  it("a command killed by a signal is recorded with the signal's status", async () => {
    expect((await runPhase("kill -9 $$")).exit).toBe("137");
  });

  it("a command the shell can't parse fails the phase instead of hanging it", async () => {
    const r = await runPhase("if then fi (");
    expect(r.exit).not.toBeNull();
    expect(r.exit).not.toBe("0");
    expect(r.log).toMatch(/syntax error|unexpected/i);
  });

  it("takes the command as written: a trailing comment, several lines, a here-document, quotes", async () => {
    expect((await runPhase("echo done # the suite")).exit).toBe("0");
    const multi = await runPhase("echo one\ncat <<EOF\ntwo $((1 + 1))\nEOF\nexit 4");
    expect(multi.log).toBe("one\ntwo 2\n");
    expect(multi.exit).toBe("4");
    expect((await runPhase(`printf '%s|%s\\n' "a b" 'c "d"'`)).log).toBe('a b|c "d"\n');
  });

  it("keeps stdout and stderr together in the log, and a `cd` in the command doesn't move the files", async () => {
    const r = await runPhase("echo out; echo err >&2; cd /; exit 5");
    expect(r.log).toBe("out\nerr\n");
    expect(r.exit).toBe("5");
  });
});

describe("a split pipeline pod runs its command through the wrapper", () => {
  it("the task container gets the command as an argument, never spliced into the script", async () => {
    const command = "npm test || exit 1";
    await launchPipelineRunner({ runId: "run_wrap", command, image: "tools:1", params: {}, secrets: {} });
    const task = k.created[0].spec.containers.find((c: any) => c.name === "task");
    expect(task.command).toEqual(phaseWrapperCommand(command));
    expect(task.command.at(-1)).toBe(command);
    expect(task.command[2]).not.toContain(command);
    expect(task.command[2]).toContain("/work/.daboss/exit");
  });
});

describe("the deploy agent's detached command", () => {
  /** Run the line the agent is told to run, wait for it, and read what the recorder would. */
  async function runDetached(command: string): Promise<{ exit: string | null; log: string }> {
    await run("sh", ["-c", `${detachedDeployCommand(command, dir)} wait`], { cwd: dir });
    return {
      exit: existsSync(`${dir}/exit`) ? (await readFile(`${dir}/exit`, "utf8")).trim() : null,
      log: existsSync(`${dir}/log`) ? await readFile(`${dir}/log`, "utf8") : "",
    };
  }

  it("records the status of a command that calls `exit`", async () => {
    expect(await runDetached("echo rolling; exit 3")).toEqual({ exit: "3", log: "rolling\n" });
    expect((await runDetached("true")).exit).toBe("0");
  });

  it("logs every part of a compound command", async () => {
    expect((await runDetached("echo build && echo rollout")).log).toBe("build\nrollout\n");
  });
});
