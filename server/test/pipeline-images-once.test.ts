import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// A commit's phase images are built once, before any of its phases launches: the real
// service + image builder + pod launcher, against a fake cluster and a fake registry.

const k = vi.hoisted(() => ({
  pods: new Map<string, Record<string, any>>(),
  /** Every image a build pod was started for (its --destination), in order. */
  builds: [] as string[],
  /** The --context of each build pod. */
  contexts: [] as string[],
  /** Images whose build fails. */
  broken: new Set<string>(),
  /** Images in the registry. */
  registry: new Set<string>(),
  /** Pipeline pods created (their run ids). */
  launched: [] as string[],
  secrets: new Set<string>(),
}));
vi.mock("@kubernetes/client-node", () => {
  const notFound = () => Object.assign(new Error("not found"), { code: 404 });
  const arg = (pod: any, flag: string): string =>
    (pod.spec.containers[0].args as string[]).find((a) => a.startsWith(`${flag}=`))!.slice(flag.length + 1);
  const core = {
    createNamespacedPod: async ({ body }: { body: any }) => {
      if (body.metadata.labels?.app === "daboss-build") {
        const image = arg(body, "--destination");
        k.builds.push(image);
        k.contexts.push(arg(body, "--context"));
        const ok = !k.broken.has(image);
        if (ok) k.registry.add(image);
        k.pods.set(body.metadata.name, { ...body, status: { phase: ok ? "Succeeded" : "Failed" } });
      } else {
        k.launched.push(body.metadata.annotations["daboss.run-id"]);
        k.pods.set(body.metadata.name, { ...body, status: { phase: "Pending" } });
      }
    },
    readNamespacedPod: async ({ name }: { name: string }) => {
      const p = k.pods.get(name);
      if (!p) throw notFound();
      return p;
    },
    deleteNamespacedPod: async ({ name }: { name: string }) => { k.pods.delete(name); },
    readNamespacedPodLog: async () => "error building image: no such file or directory",
    createNamespacedSecret: async ({ body }: { body: any }) => {
      if (k.secrets.has(body.metadata.name)) throw Object.assign(new Error("exists"), { code: 409 });
      k.secrets.add(body.metadata.name);
    },
    replaceNamespacedSecret: async () => {},
    deleteNamespacedSecret: async ({ name }: { name: string }) => { k.secrets.delete(name); },
  };
  class CoreV1Api {}
  class KubeConfig {
    loadFromCluster() {}
    makeApiClient() { return core; }
  }
  return { KubeConfig, CoreV1Api };
});

const { ensurePhaseImages, launchResolved } = await import("../src/pipeline/service.js");
const { pipelineRunPodExists } = await import("../src/agent/pod-dispatcher.js");
const { parsePipeline } = await import("../src/pipeline/config.js");

const REPO = "https://github.com/example/app";
const SHA = "c".repeat(40);
const API_IMAGE = "registry.example.test/tools/api:1";
const DB_IMAGE = "registry.example.test/tools/db:1";
const BROKEN_IMAGE = "registry.example.test/tools/broken:1";
const PIPELINE = `
phases:
  test-api:
    command: make test
    image: ${API_IMAGE}
    build: images/api
  test-web:
    command: make web
    image: ${API_IMAGE}
    build: images/api
    services:
      - image: ${DB_IMAGE}
        build: images/db
        port: 5432
  test-docs:
    command: make docs
  test-broken:
    command: make broken
    image: ${BROKEN_IMAGE}
    build: images/broken
`;

/** Requests the code under test made: pipeline-file reads (by ref) and registry checks (by image). */
const seen = { fileRefs: [] as string[], registryChecks: [] as string[] };

beforeEach(() => {
  Object.assign(k, { builds: [], contexts: [], launched: [] });
  k.pods.clear(); k.broken.clear(); k.registry.clear(); k.secrets.clear();
  seen.fileRefs = []; seen.registryChecks = [];
  k.broken.add(BROKEN_IMAGE);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/contents/.daboss/pipeline.yaml")) {
      seen.fileRefs.push(u.searchParams.get("ref") ?? "");
      return { ok: true, status: 200, json: async () => ({ content: Buffer.from(PIPELINE).toString("base64"), encoding: "base64" }) } as Response;
    }
    const m = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(u.pathname);
    if (m && init?.method === "HEAD") {
      const image = `${u.host}/${m[1]}:${m[2]}`;
      seen.registryChecks.push(image);
      const there = k.registry.has(image);
      return { ok: there, status: there ? 200 : 404, headers: new Headers() } as Response;
    }
    throw new Error(`unexpected request: ${init?.method ?? "GET"} ${url}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("ensurePhaseImages: a commit's images, once", () => {
  it("builds each distinct image one time across the phases, from the commit's own pipeline file", async () => {
    const failed = await ensurePhaseImages(REPO, SHA, "main", ["test-api", "test-web", "test-docs"], "tok");
    expect(failed).toEqual({});
    // test-api and test-web share an image: one build for it, one for the service image, none for test-docs.
    expect(k.builds).toEqual([API_IMAGE, DB_IMAGE]);
    expect(seen.fileRefs).toEqual([SHA]);
    expect(k.contexts.every((c) => c.endsWith("#refs/heads/main"))).toBe(true);
    // Build pods are gone once the images are pushed.
    expect([...k.pods.keys()]).toEqual([]);
  });

  it("reuses images that already exist: a second pass builds nothing", async () => {
    await ensurePhaseImages(REPO, SHA, "main", ["test-api", "test-web"], "tok");
    k.builds.length = 0;
    expect(await ensurePhaseImages(REPO, SHA, "main", ["test-api", "test-web"], "tok")).toEqual({});
    expect(k.builds).toEqual([]);
  });

  it("an image that can't be built fails the phases that need it, with the build's own error, and only those", async () => {
    const failed = await ensurePhaseImages(REPO, SHA, "main", ["test-broken", "test-api"], "tok");
    expect(Object.keys(failed)).toEqual(["test-broken"]);
    expect(failed["test-broken"]).toContain(`image ${BROKEN_IMAGE} could not be built`);
    expect(failed["test-broken"]).toContain("no such file or directory");
    expect(k.builds).toEqual([BROKEN_IMAGE, API_IMAGE]);
  });

  it("leaves a phase the file doesn't have to its launch", async () => {
    expect(await ensurePhaseImages(REPO, SHA, "main", ["test-gone"], "tok")).toEqual({});
    expect(k.builds).toEqual([]);
  });
});

describe("launchResolved after the commit's images are ready", () => {
  const resolved = (phase: string) => ({ ph: parsePipeline(PIPELINE).phases[phase], secrets: {}, gitToken: "tok" });

  it("creates the pod without checking the registry or building again", async () => {
    await ensurePhaseImages(REPO, SHA, "main", ["test-api", "test-web"], "tok");
    k.builds.length = 0; seen.registryChecks = [];

    await launchResolved("run_api", REPO, "main", resolved("test-api"), SHA, { imagesReady: true });
    await launchResolved("run_web", REPO, "main", resolved("test-web"), SHA, { imagesReady: true });

    expect(k.launched).toEqual(["run_api", "run_web"]);
    expect(k.builds).toEqual([]);
    expect(seen.registryChecks).toEqual([]);
    expect(await pipelineRunPodExists("run_api")).toBe(true);
    expect(await pipelineRunPodExists("run_never_launched")).toBe(false);
  });

  it("without that, a launch still builds its own missing image (every other caller)", async () => {
    await launchResolved("run_solo", REPO, "main", resolved("test-api"), SHA);
    expect(k.builds).toEqual([API_IMAGE]);
    expect(k.launched).toEqual(["run_solo"]);
  });
});
