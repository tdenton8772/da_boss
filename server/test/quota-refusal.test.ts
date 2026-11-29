import { describe, it, expect, vi, beforeEach } from "vitest";

// A pod the namespace's ResourceQuota has no room for right now is refused with
// HTTP 403 "exceeded quota". That is "not now", not a failed phase: the launcher
// must be able to tell it from every other refusal, and it must leave nothing behind.

const k = vi.hoisted(() => ({
  /** What the cluster throws at the next pod creation, if anything. */
  refuse: null as null | (() => Error),
  pods: [] as string[],
  secrets: new Set<string>(),
}));
vi.mock("@kubernetes/client-node", async (original) => {
  const core = {
    createNamespacedPod: async ({ body }: { body: any }) => {
      if (k.refuse) throw k.refuse();
      k.pods.push(body.metadata.name);
    },
    createNamespacedSecret: async ({ body }: { body: any }) => { k.secrets.add(body.metadata.name); },
    deleteNamespacedSecret: async ({ name }: { name: string }) => { k.secrets.delete(name); },
  };
  class CoreV1Api {}
  class KubeConfig {
    loadFromCluster() {}
    makeApiClient() { return core; }
  }
  return { ...(await original<typeof import("@kubernetes/client-node")>()), KubeConfig, CoreV1Api };
});

const { ApiException } = await import("@kubernetes/client-node");
const { launchPipelineRunner, isQuotaRefusal } = await import("../src/agent/pod-dispatcher.js");
const queries = await import("../src/db/queries.js");

const status = (message: string) => ({ kind: "Status", apiVersion: "v1", status: "Failure", reason: "Forbidden", code: 403, message });
const QUOTA = 'pods "daboss-pl-run-q" is forbidden: exceeded quota: compute, requested: requests.cpu=2, used: requests.cpu=7, limited: requests.cpu=8';
const launch = (runId: string) => launchPipelineRunner({
  runId, repoUrl: "https://github.com/example/app", ref: "main", command: "make test",
  params: {}, secrets: { API_KEY: "placeholder" }, gitToken: "tok",
});

beforeEach(() => { k.refuse = null; k.pods = []; k.secrets.clear(); });

describe("a pipeline pod the namespace quota has no room for", () => {
  it("fails the launch with an error isQuotaRefusal recognises, and leaves no credential secret behind", async () => {
    k.refuse = () => new ApiException(403, "Forbidden", JSON.stringify(status(QUOTA)), {});
    const err = await launch("run_q").then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApiException);
    expect(isQuotaRefusal(err)).toBe(true);
    expect(k.pods).toEqual([]);
    expect([...k.secrets]).toEqual([]);
  });

  it("the same launch goes through once there is room", async () => {
    await launch("run_q");
    expect(k.pods).toEqual(["daboss-pl-run-q"]);
  });

  it("recognises the refusal whether the client hands back the body as text or parsed", () => {
    expect(isQuotaRefusal(new ApiException(403, "Forbidden", JSON.stringify(status(QUOTA)), {}))).toBe(true);
    expect(isQuotaRefusal(new ApiException(403, "Forbidden", status(QUOTA), {}))).toBe(true);
    expect(isQuotaRefusal({ statusCode: 403, body: status(QUOTA) })).toBe(true);
  });

  it("is not confused with other refusals or failures", () => {
    // Other 403s: no permission, an admission policy, a LimitRange.
    expect(isQuotaRefusal(new ApiException(403, "Forbidden", status('pods is forbidden: User "system:serviceaccount:ns:sa" cannot create resource "pods"'), {}))).toBe(false);
    expect(isQuotaRefusal(new ApiException(403, "Forbidden", status('pods "p" is forbidden: maximum memory usage per Pod is 4Gi, but limit is 8Gi'), {}))).toBe(false);
    // The words alone, without the 403.
    expect(isQuotaRefusal(new ApiException(500, "Internal Server Error", "exceeded quota", {}))).toBe(false);
    expect(isQuotaRefusal(new Error("exceeded quota"))).toBe(false);
    expect(isQuotaRefusal(null)).toBe(false);
    expect(isQuotaRefusal(undefined)).toBe(false);
    expect(isQuotaRefusal("exceeded quota")).toBe(false);
  });
});

describe("deleteUnlaunchedPipelineRun", () => {
  const seed = (id: string, status: string) =>
    queries.insertPipelineRun({ id, repoUrl: "https://github.com/example/app", ref: "main", phase: "test", status });

  it("removes a run that never launched", async () => {
    await seed("run_waiting", "pending");
    expect(await queries.deleteUnlaunchedPipelineRun("run_waiting")).toBe(true);
    expect(await queries.getPipelineRun("run_waiting")).toBeUndefined();
  });

  it("never removes a run that has reported in or has a result", async () => {
    for (const s of ["running", "passed", "failed", "error", "aborted"]) {
      await seed(`run_${s}`, s);
      expect(await queries.deleteUnlaunchedPipelineRun(`run_${s}`)).toBe(false);
      expect((await queries.getPipelineRun(`run_${s}`))?.status).toBe(s);
    }
    expect(await queries.deleteUnlaunchedPipelineRun("run_unknown")).toBe(false);
  });
});
