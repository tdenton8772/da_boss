import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// A phase's own `timeout_minutes` reaches the recorder that enforces it; a phase
// without one gets the global limit.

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

const { parsePipeline, pipelineWarnings, applyTrustedPolicy } = await import("../src/pipeline/config.js");
const { phaseTimeoutMs, waitForFile } = await import("../src/pipeline/phase-timeout.js");
const { launchResolved } = await import("../src/pipeline/service.js");
const { config } = await import("../src/config.js");

const phases = (body: string) => parsePipeline(`phases:\n${body}`).phases;
const MINUTE = 60_000;

describe("timeout_minutes in the pipeline file", () => {
  it("is read per phase; a phase without one has none", () => {
    const p = phases(`  test-slow: { command: "make slow", image: "tools:1", timeout_minutes: 120 }\n  test: { command: "make test", image: "tools:1" }\n`);
    expect(p["test-slow"].timeout_minutes).toBe(120);
    expect(p.test.timeout_minutes).toBeUndefined();
  });

  it("must be a whole number of minutes from 1 to a day", () => {
    for (const bad of ["0", "-5", "1.5", '"30"', "soon", "1441", "true"]) {
      expect(() => phases(`  test: { command: "x", timeout_minutes: ${bad} }\n`), bad).toThrow(/timeout_minutes must be a whole number of minutes from 1 to 1440/);
    }
    expect(phases(`  test: { command: "x", image: "t:1", timeout_minutes: 1440 }\n`).test.timeout_minutes).toBe(1440);
  });

  it("warns where it would have no effect: a phase with no image of its own, or one an agent runs", () => {
    const w = pipelineWarnings(parsePipeline(`phases:
  test: { command: "x", timeout_minutes: 10 }
  deploy: { command: "y", gate: human, image: "t:1", timeout_minutes: 10 }
  test-ok: { command: "z", image: "t:1", timeout_minutes: 10 }
`));
    expect(w.some((s) => s.includes("'test' sets timeout_minutes") && s.includes("add an image"))).toBe(true);
    expect(w.some((s) => s.includes("'deploy' sets timeout_minutes") && s.includes("runs as an agent"))).toBe(true);
    expect(w.some((s) => s.includes("'test-ok'"))).toBe(false);
  });

  it("is the branch's to set on a branch run, like its command and size", () => {
    const p = phases(`  test: { command: "x", image: "t:1", timeout_minutes: 90 }\n`);
    const trusted = phases(`  test: { command: "x", image: "t:1", timeout_minutes: 30 }\n`);
    expect(applyTrustedPolicy(p.test, trusted.test, "feature").timeout_minutes).toBe(90);
  });
});

describe("the limit reaches the recorder", () => {
  const saved = config.pipelineTimeoutMinutes;
  beforeEach(() => { k.created = []; });
  afterEach(() => { config.pipelineTimeoutMinutes = saved; });
  const launch = async (yamlPhase: string) => {
    const ph = phases(`  test: ${yamlPhase}\n`).test;
    await launchResolved("run_t", null as never, undefined, { ph, secrets: {}, gitToken: "" });
    return k.created.at(-1)!.spec.containers as Array<{ name: string; env: Array<{ name: string; value?: string }> }>;
  };
  const limitOf = (containers: Awaited<ReturnType<typeof launch>>, name: string) =>
    containers.find((c) => c.name === name)?.env.find((e) => e.name === "PIPELINE_TIMEOUT_MINUTES")?.value;

  it("a phase's timeout_minutes is what its recorder waits", async () => {
    expect(limitOf(await launch(`{ command: "make slow", image: "tools:1", timeout_minutes: 120 }`), "recorder")).toBe("120");
  });

  it("a phase without one gets the global limit", async () => {
    expect(limitOf(await launch(`{ command: "make test", image: "tools:1" }`), "recorder")).toBe("60");
    config.pipelineTimeoutMinutes = 45;
    expect(limitOf(await launch(`{ command: "make test", image: "tools:1" }`), "recorder")).toBe("45");
  });

  it("the recorder turns it into its wait, falling back to 60 minutes on anything else", () => {
    expect(phaseTimeoutMs("120")).toBe(120 * MINUTE);
    expect(phaseTimeoutMs("45")).toBe(45 * MINUTE);
    for (const raw of [undefined, "", "soon", "0", "-5"]) expect(phaseTimeoutMs(raw)).toBe(60 * MINUTE);
  });
});

describe("waiting for the phase's exit file", () => {
  let dir = "";
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "phase-timeout-")); });
  afterEach(async () => { await rm(dir, { recursive: true }); });

  it("returns as soon as the file is there", async () => {
    const file = path.join(dir, "exit");
    setTimeout(() => { void writeFile(file, "0\n"); }, 30);
    expect(await waitForFile(file, 5_000, 5)).toBe(true);
  });

  it("gives up once the limit has passed", async () => {
    const started = Date.now();
    expect(await waitForFile(path.join(dir, "exit"), 60, 5)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
