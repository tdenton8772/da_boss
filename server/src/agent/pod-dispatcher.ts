/**
 * Pod dispatcher — the boss creates/deletes ONE k8s pod per agent via the k8s
 * API (in-cluster ServiceAccount). Each agent runs on the CREDENTIAL OF THE USER
 * WHO DISPATCHED IT: the boss decrypts that user's stored token and mounts it in
 * a short-lived per-agent Secret, deleted when the pod is reaped. No shared/
 * standing token — usage bills to the dispatching user.
 */
import * as k8s from "@kubernetes/client-node";
import * as queries from "../db/queries.js";
import { getCipher } from "../crypto/cipher.js";
import { deleteRemoteBranch, normalizeGitUrl, authedUrl } from "../utils/git.js";
import type { AgentRecord } from "../types/agent.js";
import { config } from "../config.js";
import { resolvePresetConfigured, normalizeSize } from "./sizing.js";
import { resolveAgentImage } from "./agent-image.js";
import { getFileContents } from "../forge/github.js";
import { parsePipeline, PIPELINE_PATH } from "../pipeline/config.js";
import { logger } from "../utils/logger.js";
import { workloadPodSpec } from "./pod-spec.js";

const NAMESPACE = process.env.POD_NAMESPACE || "daboss";
const WORKER_IMAGE = config.workerImage;
// da_boss's OS-only base (the Dockerfile's `os` stage). Set → repo agent images
// hold only the repo's toolchain and get da_boss's /app from WORKER_IMAGE as an
// image volume, so a da_boss deploy doesn't rebuild them. See agent/agent-image.ts.
const AGENT_BASE_IMAGE = config.agentBaseImage;
const APP_SECRET = process.env.APP_SECRET_NAME || "daboss-app";

let coreApi: k8s.CoreV1Api | null = null;

function api(): k8s.CoreV1Api {
  if (!coreApi) {
    const kc = new k8s.KubeConfig();
    kc.loadFromCluster();
    coreApi = kc.makeApiClient(k8s.CoreV1Api);
  }
  return coreApi;
}

const WORKSPACE_SIZE = process.env.WORKSPACE_PVC_SIZE || "20Gi";
// How long a pipeline run may sit non-terminal with no pod before it is treated as
// orphaned. Generous on purpose: the row is written before the pod exists, and the
// sweep additionally refuses to run while any kaniko build is in flight.
const ORPHAN_RUN_GRACE_MS = Number(process.env.DABOSS_ORPHAN_RUN_GRACE_MS) || 15 * 60 * 1000;

/** RFC1123 segment: lowercase alphanumeric + '-', NO leading/trailing '-'
 *  (a nanoid can end in '-'/'_', which would otherwise make an invalid name). */
function rfc1123(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}

export function agentPodName(agentId: string): string {
  return `daboss-agent-${rfc1123(agentId)}`;
}
function agentSecretName(agentId: string): string {
  return `${agentPodName(agentId)}-cred`;
}
function userWorkspacePvcName(userId: string): string {
  return `daboss-ws-${rfc1123(userId)}`;
}

/** RWO co-location: a per-user workspace PVC can attach to only ONE node. If any
 *  live pod (agent or cleanup) already mounts this PVC, every new pod for the
 *  same user MUST land on that node — otherwise it deadlocks in Multi-Attach
 *  ("Volume is already used by pod(s) …") and never starts. Returns the node
 *  currently holding the volume, or null when nothing live mounts it (the
 *  scheduler is free). Best-effort: on API error we fall back to scheduler luck,
 *  which is exactly the pre-fix behavior. */
async function nodeHoldingPvc(pvcName: string, excludePod?: string): Promise<string | null> {
  try {
    const pods = await api().listNamespacedPod({ namespace: NAMESPACE, labelSelector: "app in (daboss-agent, daboss-cleanup)" });
    for (const p of pods.items || []) {
      if (!p.spec?.nodeName) continue; // unscheduled pods don't hold an attachment
      if (excludePod && p.metadata?.name === excludePod) continue;
      const phase = p.status?.phase;
      if (phase !== "Running" && phase !== "Pending") continue;
      if ((p.spec.volumes || []).some((v) => v.persistentVolumeClaim?.claimName === pvcName)) {
        return p.spec.nodeName;
      }
    }
  } catch (err) {
    logger.warn({ pvcName, err: err instanceof Error ? err.message : String(err) }, "PVC holder lookup failed — scheduling without co-location");
  }
  return null;
}

/** Required node affinity pinning a pod to the volume-holding node. Uses
 *  nodeAffinity (not spec.nodeName) so the scheduler still enforces resource
 *  fit — a full node surfaces as a clear Unschedulable event instead of a
 *  silent Multi-Attach wedge. */
function pinToNode(node: string | null): Pick<k8s.V1PodSpec, "affinity"> | Record<string, never> {
  if (!node) return {};
  return {
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [node] }] }],
        },
      },
    },
  };
}

/** Per-tenant shard: an RWO PVC per user, provisioned on first dispatch. The
 *  user's repo mirror + clones live here; their agents co-locate on its node
 *  (WaitForFirstConsumer). Persists across agents; never shared across users. */
async function ensureUserWorkspacePvc(userId: string): Promise<string> {
  const name = userWorkspacePvcName(userId);
  try {
    await api().readNamespacedPersistentVolumeClaim({ name, namespace: NAMESPACE });
    return name; // already exists
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 404 && e.statusCode !== 404) throw err;
  }
  const pvc: k8s.V1PersistentVolumeClaim = {
    // user id → label must be sanitized (a nanoid can end in '-'/'_', which k8s
    // rejects as a label value); keep the exact id in an annotation.
    metadata: {
      name, namespace: NAMESPACE,
      labels: { app: "daboss-workspace", "daboss.user-id": rfc1123(userId) },
      annotations: { "daboss.user-id-raw": userId },
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: WORKSPACE_SIZE } },
    },
  };
  try {
    await api().createNamespacedPersistentVolumeClaim({ namespace: NAMESPACE, body: pvc });
    logger.info({ userId, pvc: name }, "Created per-user workspace PVC");
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 409 && e.statusCode !== 409) throw err;
  }
  return name;
}

function envKeyForKind(kind: string): "ANTHROPIC_API_KEY" | "CLAUDE_CODE_OAUTH_TOKEN" {
  return kind === "anthropic_api_key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";
}

async function upsertAgentCredSecret(name: string, data: Record<string, string>): Promise<void> {
  const body: k8s.V1Secret = {
    metadata: { name, namespace: NAMESPACE, labels: { app: "daboss-agent" } },
    type: "Opaque",
    stringData: data,
  };
  try {
    await api().createNamespacedSecret({ namespace: NAMESPACE, body });
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code === 409 || e.statusCode === 409) {
      // Already exists (a re-dispatch). We hold only get/create/delete on secrets
      // — NOT update/patch — so replace() 403s. Delete + recreate instead: it works
      // within minimal RBAC AND guarantees a fresh credential (replace would have
      // risked leaving a stale secret in place if the token had rotated).
      await api().deleteNamespacedSecret({ name, namespace: NAMESPACE });
      await api().createNamespacedSecret({ namespace: NAMESPACE, body });
    } else {
      throw err;
    }
  }
}

async function deleteAgentCredSecret(agentId: string): Promise<void> {
  try {
    await api().deleteNamespacedSecret({ name: agentSecretName(agentId), namespace: NAMESPACE });
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 404 && e.statusCode !== 404) {
      logger.warn({ agentId, err: e }, "Failed to delete agent cred secret");
    }
  }
}

/** Current phase of a pod, or null if it doesn't exist. */
async function getPodPhase(name: string): Promise<string | null> {
  try {
    const res = (await api().readNamespacedPod({ name, namespace: NAMESPACE })) as { status?: { phase?: string } };
    return res.status?.phase ?? null;
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code === 404 || e.statusCode === 404) return null;
    throw err;
  }
}

/** Poll until a pod is fully gone (its name is released) so a fresh create won't
 *  409. Bounded; returns after the timeout regardless (the create will surface any
 *  lingering conflict). */
async function waitForPodGone(name: string, timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((await getPodPhase(name)) === null) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function createAgentPod(agentId: string, turnPrompt?: string): Promise<void> {
  const agent = await queries.getAgent(agentId);
  if (!agent) throw new Error(`Agent ${agentId} not found`);
  if (!agent.created_by_user_id) {
    throw new Error("Agent has no owner — cannot resolve a Claude credential");
  }
  // T-shirt size → pod resources (admin-configured presets; defaults to M when unset).
  const agentPreset = await resolvePresetConfigured(agent.size);
  const cred = await queries.getUserCredential(agent.created_by_user_id);
  if (!cred) {
    throw new Error("No Claude credential on file for you — add one in Settings before running an agent");
  }
  const token = await getCipher().decrypt({ ciphertext: cred.ciphertext, nonce: cred.nonce, keyRef: cred.key_ref });
  const envKey = envKeyForKind(cred.kind);

  // ephemeral per-agent secret carrying the dispatcher's decrypted token(s)
  const secretData: Record<string, string> = { [envKey]: token };

  // the dispatcher's git PAT too, if they have one — so their agent clones/pushes
  // private repos as them
  const gitCred = await queries.getUserGitCredential(agent.created_by_user_id);
  let hasGit = false;
  if (gitCred) {
    secretData.GIT_TOKEN = await getCipher().decrypt({
      ciphertext: gitCred.ciphertext,
      nonce: gitCred.nonce,
      keyRef: gitCred.key_ref,
    });
    hasGit = true;
  }

  // Repo-declared data seed for agents: a phase marked `expose_to_agents: true`
  // has its latest PASSED artifact delivered into the pod as the $DABOSS_SEED
  // file (e.g. last night's DB snapshot), so agents work against real data
  // instead of improvising blank databases. Best-effort: no pipeline config, no
  // marked phase, or no artifact yet → no seed, never a dispatch failure.
  let hasSeed = false;
  if (agent.repo_url && hasGit) {
    try {
      const yamlText = await getFileContents(agent.repo_url, PIPELINE_PATH, "main", secretData.GIT_TOKEN);
      const phaseName = yamlText
        ? Object.entries(parsePipeline(yamlText).phases).find(([, ph]) => ph.expose_to_agents)?.[0]
        : undefined;
      if (phaseName) {
        const latest = await queries.getLatestPassedArtifact(agent.repo_url, phaseName);
        // Rides in the pod Secret (etcd ~1MiB cap) — same bound as phase seeds.
        if (latest && Buffer.byteLength(latest.artifact, "utf8") <= 900_000) {
          secretData.DABOSS_SEED = latest.artifact;
          hasSeed = true;
        }
      }
    } catch (err) {
      logger.warn({ agentId, err: err instanceof Error ? err.message : String(err) }, "agent seed resolution failed — dispatching without");
    }
  }

  // A deploy-manager agent (pipeline_run_id) runs its phase's command itself, so it needs the phase's
  // declared secrets (`requires`) just as the plain runner gets them: resolved the same way (resolvePhase:
  // the trusted ref's pipeline file, the run owner's secrets). A missing secret fails the dispatch loudly.
  const phaseSecretKeys: string[] = [];
  if (agent.pipeline_run_id) {
    const run = await queries.getPipelineRun(agent.pipeline_run_id);
    if (run && run.repo_url && run.created_by_user_id) {
      const { resolvePhase } = await import("../pipeline/service.js");   // service imports this module
      const r = await resolvePhase(run.created_by_user_id, run.repo_url, run.git_ref || undefined, run.phase);
      for (const [k, v] of Object.entries(r.secrets)) {
        if (k in secretData) continue;                                     // never shadow the agent's own tokens
        secretData[k] = v;
        phaseSecretKeys.push(k);
      }
    }
  }

  // Self-provisioning agent image: if the repo declares `.daboss/agent.Dockerfile`,
  // build it once (kaniko, keyed by base+Dockerfile) and run the agent in it; else the
  // generic base. A deploy/custom agent (worker_image already set) keeps its image.
  let agentImage = agent.worker_image || WORKER_IMAGE;
  let mountApp = false;
  if (!agent.worker_image && agent.repo_url && hasGit) {
    ({ image: agentImage, mountApp } = await resolveAgentImage({
      repoUrl: agent.repo_url,
      ref: agent.repo_ref || undefined,
      gitToken: secretData.GIT_TOKEN,
      baseImage: WORKER_IMAGE,
      toolchainBase: AGENT_BASE_IMAGE || undefined,
      target: agent.toolchain || undefined,
      onProgress: (msg) => { void queries.insertAgentEvent(agentId, "message", { role: "system", content: `🧱 ${msg}` }).catch(() => {}); },
    }));
  }

  const secretName = agentSecretName(agentId);
  await upsertAgentCredSecret(secretName, secretData);

  // per-user shard (RWO PVC) — holds the repo mirror + clones for this user
  const wsPvc = await ensureUserWorkspacePvc(agent.created_by_user_id);

  const name = agentPodName(agentId);
  // Replace a leftover pod from a prior run. Agent pods use restartPolicy:Never,
  // so after they exit they linger in a terminal phase (Succeeded/Failed). Reusing
  // one on resume would run its ORIGINAL (now-stale) image AND never process the
  // new turn — the "resume starts with the old image / does nothing" bug. Delete a
  // terminal pod and wait for its name to clear so the create below makes a FRESH
  // pod on the current image with this turn's prompt. Leave a genuinely-running
  // pod alone (don't double-dispatch).
  const existingPhase = await getPodPhase(name);
  if (existingPhase === "Running" || existingPhase === "Pending") {
    logger.warn({ agentId, pod: name, phase: existingPhase }, "Agent pod already active — not re-dispatching");
    return;
  }
  if (existingPhase) {
    logger.info({ agentId, pod: name, phase: existingPhase }, "Replacing terminal agent pod for resume");
    try {
      await api().deleteNamespacedPod({ name, namespace: NAMESPACE });
    } catch (err: unknown) {
      const e = err as { code?: number; statusCode?: number };
      if (e.code !== 404 && e.statusCode !== 404) throw err;
    }
    await waitForPodGone(name);
  }
  // Land on the node already holding this user's RWO volume (if any) — see
  // nodeHoldingPvc. Exclude our own name: a terminal leftover pod of THIS agent
  // was just deleted above and mustn't pin us to its old node.
  const volumeNode = await nodeHoldingPvc(wsPvc, name);
  const pod: k8s.V1Pod = {
    metadata: {
      name,
      namespace: NAMESPACE,
      labels: { app: "daboss-agent" },
      // agent id in an annotation — labels reject arbitrary values (e.g. a nanoid
      // ending in '-'/'_'); annotations don't
      annotations: { "daboss.agent-id": agentId },
    },
    spec: {
      restartPolicy: "Never",
      ...pinToNode(volumeNode),
      // Opt-in identity: a deploy-manager agent runs as its deploy SA so its
      // kubectl/cloud CLI can drive a real deploy. Default agents get no service-account
      // token at all (no k8s access from agent code). Plus node placement + pull secret.
      ...workloadPodSpec({ serviceAccount: agent.service_account }),
      // Native sidecar (initContainer with restartPolicy: Always) — starts before
      // the agent, shares its volumes for live C2, and is auto-terminated by k8s
      // when the agent (main container) exits, so the pod still completes. No k8s
      // API access, so the SA token isn't needed here (agent code can't reach it).
      ...(config.agentSidecar
        ? {
            initContainers: [
              {
                name: "sidecar",
                image: WORKER_IMAGE,
                imagePullPolicy: "IfNotPresent" as const,
                restartPolicy: "Always" as const,
                command: ["node", "dist/sidecar/index.js"],
                env: [
                  { name: "AGENT_ID", value: agentId },
                  { name: "WORK_DIR", value: "/work" },
                  { name: "POD_NAMESPACE", value: NAMESPACE },
                  { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: APP_SECRET, key: "DATABASE_URL" } } },
                ],
                volumeMounts: [
                  { name: "work", mountPath: "/work" },
                  { name: "workspace", mountPath: "/ws" },
                ],
                resources: { requests: { cpu: "25m", memory: "64Mi" }, limits: { memory: "128Mi" } },
              },
            ],
          }
        : {}),
      containers: [
        {
          name: "agent",
          // The self-provisioned repo image (or a custom worker_image, e.g. a
          // gcloud/kubectl image for a deploy-manager agent), else the generic base.
          image: agentImage,
          imagePullPolicy: "IfNotPresent",
          // A toolchain-only image has no /app or WORKDIR of its own — run from the
          // mounted worker code.
          ...(mountApp ? { workingDir: "/app/server" } : {}),
          command: ["node", "dist/worker/index.js"],
          env: [
            { name: "AGENT_ID", value: agentId },
            { name: "WORK_DIR", value: "/work" },
            { name: "WORKSPACE_DIR", value: "/ws" }, // per-user shard mount
            { name: "LEASE_MODE", value: config.leaseMode }, // edit-time freeze-lease hook
            ...(turnPrompt ? [{ name: "TURN_PROMPT", value: turnPrompt }] : []),
            { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: APP_SECRET, key: "DATABASE_URL" } } },
            // the dispatching user's own token(s) (from the ephemeral per-agent secret)
            { name: envKey, valueFrom: { secretKeyRef: { name: secretName, key: envKey } } },
            ...(hasGit
              ? [{ name: "GIT_TOKEN", valueFrom: { secretKeyRef: { name: secretName, key: "GIT_TOKEN" } } }]
              : []),
            ...(hasSeed ? [{ name: "DABOSS_SEED", value: "/daboss-seed/seed" }] : []),
            ...phaseSecretKeys.map((k) => ({ name: k, valueFrom: { secretKeyRef: { name: secretName, key: k } } })),
          ],
          volumeMounts: [
            { name: "work", mountPath: "/work" },
            { name: "workspace", mountPath: "/ws" },
            ...(hasSeed ? [{ name: "seed", mountPath: "/daboss-seed", readOnly: true }] : []),
            ...(mountApp ? [{ name: "daboss-app", mountPath: "/app", subPath: "app", readOnly: true }] : []),
          ],
          resources: { requests: agentPreset.requests, limits: agentPreset.limits },
        },
        // Deploy-manager agents execute a pipeline_run: a recorder co-container
        // watches /work/.daboss/exit (the deploy's real exit code, written by the
        // agent) and records the run's pass/fail through the normal recorder →
        // NOTIFY → completion path. So the DEPLOY's exit code drives the run — the
        // agent's own (unreliable) exit is irrelevant to tracking. Pod restartPolicy
        // is Never, so the recorder exits cleanly after recording.
        ...(agent.pipeline_run_id
          ? [{
              name: "recorder",
              image: WORKER_IMAGE,
              imagePullPolicy: "IfNotPresent" as const,
              command: ["node", "dist/pipeline/recorder.js"],
              env: [
                { name: "RUN_ID", value: agent.pipeline_run_id },
                { name: "WORK_DIR", value: "/work" },
                { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: APP_SECRET, key: "DATABASE_URL" } } },
              ],
              volumeMounts: [{ name: "work", mountPath: "/work" }],
              resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "256Mi" } },
            }]
          : []),
      ],
      volumes: [
        { name: "work", emptyDir: {} },
        { name: "workspace", persistentVolumeClaim: { claimName: wsPvc } },
        ...(hasSeed ? [{ name: "seed", secret: { secretName, items: [{ key: "DABOSS_SEED", path: "seed" }] } }] : []),
        // da_boss's code for a toolchain-only image: WORKER_IMAGE's filesystem as a
        // read-only image volume (k8s ImageVolume) — no copy, no build, and always
        // the deployed worker. The sidecar runs from it too, so it is usually already
        // on the node.
        ...(mountApp ? [{ name: "daboss-app", image: { reference: WORKER_IMAGE, pullPolicy: "IfNotPresent" } }] : []),
      ],
    },
  };

  try {
    await api().createNamespacedPod({ namespace: NAMESPACE, body: pod });
    logger.info({ agentId, pod: name, credKind: cred.kind, hasSeed }, "Created agent pod with dispatcher's credential");
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code === 409 || e.statusCode === 409) {
      logger.warn({ agentId, pod: name }, "Agent pod already exists — leaving it");
      return;
    }
    // don't leak the secret if the pod couldn't be created
    await deleteAgentCredSecret(agentId);
    throw err;
  }
}

export async function deleteAgentPod(agentId: string): Promise<void> {
  const name = agentPodName(agentId);
  try {
    await api().deleteNamespacedPod({ name, namespace: NAMESPACE });
    logger.info({ agentId, pod: name }, "Deleted agent pod");
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 404 && e.statusCode !== 404) throw err;
  }
  await deleteAgentCredSecret(agentId);
}

/**
 * Best-effort remote-branch cleanup when an agent is deleted, so a finished
 * agent's branch doesn't linger in the shared repo. Uses the agent OWNER's git
 * token (branches are pushed as them). Skipped — never fatal — when there's no
 * repo/branch/token, or when a SIBLING agent still targets the same branch (the
 * per-work branch is shared across runs). Returns what happened for the UI.
 */
export async function deleteAgentRemoteBranch(
  agent: AgentRecord
): Promise<{ deleted: boolean; branch?: string; reason?: string }> {
  const { repo_url: repoUrl, branch, created_by_user_id: ownerId } = agent;
  if (!repoUrl || !branch) return { deleted: false, reason: "no repo/branch" };
  if (!ownerId) return { deleted: false, reason: "no owner" };

  const others = await queries.countOtherAgentsOnBranch(repoUrl, branch, agent.id);
  if (others > 0) return { deleted: false, branch, reason: `shared with ${others} other agent(s)` };

  const gitCred = await queries.getUserGitCredential(ownerId);
  if (!gitCred) return { deleted: false, branch, reason: "owner has no git credential" };

  try {
    const token = await getCipher().decrypt({
      ciphertext: gitCred.ciphertext,
      nonce: gitCred.nonce,
      keyRef: gitCred.key_ref,
    });
    await deleteRemoteBranch(repoUrl, branch, token);
    logger.info({ agentId: agent.id, branch }, "Deleted agent's remote branch");
    return { deleted: true, branch };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    const detail = (e.stderr && e.stderr.trim()) || e.message || String(err);
    logger.warn({ agentId: agent.id, branch, err: detail }, "Remote branch delete failed");
    return { deleted: false, branch, reason: detail.slice(0, 200) };
  }
}

/**
 * Launch a short-lived pod that removes a deleted agent's persisted state from
 * the user's shard, audit-logs it, and deletes itself. The boss can't do this
 * directly — the shard is RWO + node-affine, so only a pod scheduled onto its
 * node can mount it. No-op (returns false) if the agent has no owner or the
 * user's shard doesn't exist. Best-effort: reconciliation on the next worker
 * start is the backstop.
 */
export async function launchStateCleanupPod(agent: AgentRecord): Promise<boolean> {
  const ownerId = agent.created_by_user_id;
  if (!ownerId) return false;
  const pvc = userWorkspacePvcName(ownerId);
  try {
    await api().readNamespacedPersistentVolumeClaim({ name: pvc, namespace: NAMESPACE });
  } catch {
    return false; // no shard → nothing persisted to clean
  }

  const name = `daboss-cleanup-${rfc1123(agent.id)}`;
  const volumeNode = await nodeHoldingPvc(pvc, name);
  const pod: k8s.V1Pod = {
    metadata: {
      name,
      namespace: NAMESPACE,
      labels: { app: "daboss-cleanup" },
      annotations: { "daboss.agent-id": agent.id },
    },
    spec: {
      restartPolicy: "Never",
      ...pinToNode(volumeNode),
      ...workloadPodSpec({ serviceAccount: "daboss" }), // needs pods-delete RBAC to remove itself
      containers: [
        {
          name: "cleanup",
          image: WORKER_IMAGE,
          imagePullPolicy: "IfNotPresent",
          command: ["node", "dist/worker/cleanup.js"],
          env: [
            { name: "AGENT_ID", value: agent.id },
            { name: "CLEANUP_SESSION_ID", value: agent.sdk_session_id || "" },
            { name: "CLEANUP_USER_ID", value: ownerId },
            { name: "WORKSPACE_DIR", value: "/ws" },
            { name: "POD_NAMESPACE", value: NAMESPACE },
            { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: APP_SECRET, key: "DATABASE_URL" } } },
          ],
          volumeMounts: [{ name: "workspace", mountPath: "/ws" }],
          resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "256Mi" } },
        },
      ],
      volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: pvc } }],
    },
  };

  try {
    await api().createNamespacedPod({ namespace: NAMESPACE, body: pod });
    logger.info({ agentId: agent.id, pod: name }, "Launched state-cleanup pod");
    return true;
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code === 409 || e.statusCode === 409) return true; // one already running
    logger.warn({ agentId: agent.id, err: e }, "Failed to launch cleanup pod");
    return false;
  }
}

/**
 * Launch a generic pipeline-runner pod for one phase. The boss has already
 * resolved the command + decrypted the required secrets (keyed by env-var name),
 * so we inject them via an ephemeral Secret + params as plain env. The runner
 * never sees the cipher key or other secrets.
 */
// Poll each declared service port until all accept a connection (readiness), so
// the task doesn't run `mix ecto.create` before Postgres is up. Runs in WORKER_IMAGE (node).
const WAIT_SERVICES_SCRIPT =
  "const net=require('net');const ports=(process.env.WAIT_PORTS||'').split(',').filter(Boolean).map(Number);const start=Date.now();" +
  "const check=p=>new Promise(r=>{const s=net.connect(p,'127.0.0.1');s.on('connect',()=>{s.destroy();r(true)});s.on('error',()=>r(false));s.setTimeout(1000,()=>{s.destroy();r(false)})});" +
  "(async function loop(){const res=await Promise.all(ports.map(check));if(res.every(Boolean)){console.log('services ready');process.exit(0)}if(Date.now()-start>180000){console.error('timeout waiting for services');process.exit(1)}setTimeout(loop,1500)})();";

/** After a shallow clone of the ref, move /work to $PIPELINE_SHA (fetched by sha:
 *  GitHub serves any reachable commit). Fails the clone step if it can't. */
export const PIN_SHA_SH = `git -C /work fetch -q --depth 1 origin "$PIPELINE_SHA" && git -C /work checkout -q --detach FETCH_HEAD`;

/** The task container's command in a split pod: run the phase command, keep its
 *  output in <dir>/log and ALWAYS write its exit status to <dir>/exit (the
 *  recorder's signal that the phase is over).
 *
 *  The command runs in its own `sh -c`, handed over as an argument rather than
 *  spliced into the wrapper's text. Whatever it does to its shell (`exit 3`,
 *  `set -e`, `exec`, a syntax error, a trailing comment, a here-document) ends
 *  that shell only; the wrapper still records the status. Spliced in, an `exit`
 *  left the wrapper before the exit file was written and the recorder waited for
 *  the whole timeout. */
export function phaseWrapperCommand(command: string, dir = "/work/.daboss"): string[] {
  return ["sh", "-c", `mkdir -p "${dir}"; sh -c "$1" > "${dir}/log" 2>&1; echo $? > "${dir}/exit"`, "daboss-phase", command];
}

export async function launchPipelineRunner(opts: {
  runId: string;
  repoUrl?: string | null;
  ref?: string | null;
  // Test exactly this commit of `ref` (the main watcher pins a run to the head it
  // saw, so a phase launched minutes later doesn't test a newer push).
  sha?: string | null;
  command: string;
  image?: string | null; // toolchain image; when set → split-container pod
  params: Record<string, string>;
  secrets: Record<string, string>; // env-var name → plaintext
  gitToken?: string;
  services?: Array<{ image: string; name?: string; port?: number; env?: Record<string, string> }>;
  serviceAccount?: string; // KSA the pod runs as (Workload Identity for deploy phases)
  size?: string | null; // phase `size:` → the task container's resources from the size presets
  // Phase `timeout_minutes:` → how long the recorder waits for the phase (split pod).
  // Absent: the global limit (config.pipelineTimeoutMinutes).
  timeoutMinutes?: number | null;
  // Bytes for the $DABOSS_SEED file (an upstream phase's artifact — e.g. a data
  // snapshot). Rides in the pod Secret, surfaced as a mounted file, never env.
  seedArtifact?: string;
}): Promise<void> {
  const name = pipelinePodName(opts.runId);
  const secretName = `${name}-cred`;
  const secretData: Record<string, string> = { ...opts.secrets };
  if (opts.gitToken) secretData.GIT_TOKEN = opts.gitToken;
  // authed clone URL is a secret (carries the token) — used by the split init container
  if (opts.image && opts.repoUrl) secretData.CLONE_URL = authedUrl(normalizeGitUrl(opts.repoUrl), opts.gitToken || "");
  if (opts.seedArtifact) secretData.DABOSS_SEED = opts.seedArtifact;
  const hasSecret = Object.keys(secretData).length > 0;
  if (hasSecret) await upsertAgentCredSecret(secretName, secretData);

  // Seed file mount: the secret key surfaces at /daboss-seed/seed; the command
  // reads it via $DABOSS_SEED. (A file, not env — seeds can approach 1MiB.)
  const seedVolume = opts.seedArtifact
    ? [{ name: "seed", secret: { secretName, items: [{ key: "DABOSS_SEED", path: "seed" }] } }]
    : [];
  const seedMount = opts.seedArtifact ? [{ name: "seed", mountPath: "/daboss-seed", readOnly: true }] : [];
  const seedEnv = opts.seedArtifact ? [{ name: "DABOSS_SEED", value: "/daboss-seed/seed" }] : [];

  const dbEnv = { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: APP_SECRET, key: "DATABASE_URL" } } };
  const paramEnv = Object.entries(opts.params).map(([k, v]) => ({ name: k, value: v }));
  const secretEnv = Object.keys(opts.secrets).map((k) => ({ name: k, valueFrom: { secretKeyRef: { name: secretName, key: k } } }));

  // The phase's declared size, else the task defaults below (unchanged).
  const sized = opts.size && normalizeSize(opts.size) ? await resolvePresetConfigured(opts.size) : null;
  const taskResources = (dflt: { requests: Record<string, string>; limits: Record<string, string> }) =>
    sized ? { requests: { cpu: sized.requests.cpu, memory: sized.requests.memory }, limits: { memory: sized.limits.memory } } : dflt;

  let pod: k8s.V1Pod;
  if (opts.image) {
    // Split-container: the phase runs in its OWN toolchain image (no da_boss/node).
    // da_boss init clones; the toolchain runs the wrapped command; a da_boss
    // recorder shares /work and records the exit/log/artifact.
    const services = opts.services || [];
    // Backing services (e.g. a test Postgres) run as NATIVE sidecars — initContainers
    // with restartPolicy: Always start before the task and keep running, and k8s
    // terminates them once the task+recorder finish, so the Job pod still completes.
    const serviceSidecars = services.map((s, i) => ({
      name: (s.name || `svc-${i}`).toLowerCase().replace(/[^a-z0-9-]/g, "-"),
      image: s.image,
      imagePullPolicy: "IfNotPresent" as const,
      restartPolicy: "Always" as const,
      env: Object.entries(s.env || {}).map(([k, v]) => ({ name: k, value: v })),
      resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "1Gi" } },
    }));
    const waitPorts = services.map((s) => s.port).filter((p): p is number => typeof p === "number");
    const waitInit = waitPorts.length
      ? [{
          name: "wait-services",
          image: WORKER_IMAGE,
          imagePullPolicy: "IfNotPresent" as const,
          command: ["node", "-e", WAIT_SERVICES_SCRIPT],
          env: [{ name: "WAIT_PORTS", value: waitPorts.join(",") }],
        }]
      : [];
    pod = {
      metadata: { name, namespace: NAMESPACE, labels: { app: "daboss-pipeline" }, annotations: { "daboss.run-id": opts.runId } },
      spec: {
        restartPolicy: "Never",
        ...workloadPodSpec({ serviceAccount: opts.serviceAccount }),
        initContainers: [
          ...serviceSidecars,
          {
            name: "clone",
            image: WORKER_IMAGE,
            imagePullPolicy: "IfNotPresent",
            command: ["sh", "-c", opts.repoUrl
              ? `git clone --depth 1 ${opts.ref ? `--branch "$PIPELINE_REF"` : ""} "$CLONE_URL" /work${opts.sha ? ` && ${PIN_SHA_SH}` : ""} && mkdir -p /work/.daboss`
              : `mkdir -p /work/.daboss`],
            env: [
              ...(opts.ref ? [{ name: "PIPELINE_REF", value: opts.ref }] : []),
              ...(opts.sha ? [{ name: "PIPELINE_SHA", value: opts.sha }] : []),
              ...(opts.repoUrl ? [{ name: "CLONE_URL", valueFrom: { secretKeyRef: { name: secretName, key: "CLONE_URL" } } }] : []),
            ],
            volumeMounts: [{ name: "work", mountPath: "/work" }],
          },
          ...waitInit,
        ],
        containers: [
          {
            name: "task",
            image: opts.image,
            // IfNotPresent so a locally-built toolchain image (e.g. a prebaked
            // elixir-test image in the kind node store) is used without a registry;
            // pinned public tags are also cached rather than re-pulled.
            imagePullPolicy: "IfNotPresent",
            workingDir: "/work",
            command: phaseWrapperCommand(opts.command),
            env: [
              { name: "DABOSS_ARTIFACT", value: "/work/.daboss/artifact" },
              ...seedEnv,
              ...paramEnv,
              ...secretEnv,
            ],
            volumeMounts: [{ name: "work", mountPath: "/work" }, ...seedMount],
            resources: taskResources({ requests: { cpu: "250m", memory: "512Mi" }, limits: { memory: "2Gi" } }),
          },
          {
            name: "recorder",
            image: WORKER_IMAGE,
            imagePullPolicy: "IfNotPresent",
            command: ["node", "dist/pipeline/recorder.js"],
            env: [
              { name: "RUN_ID", value: opts.runId }, { name: "WORK_DIR", value: "/work" }, dbEnv,
              { name: "PIPELINE_TIMEOUT_MINUTES", value: String(opts.timeoutMinutes ?? config.pipelineTimeoutMinutes) },
            ],
            volumeMounts: [{ name: "work", mountPath: "/work" }],
            resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { memory: "256Mi" } },
          },
        ],
        volumes: [{ name: "work", emptyDir: {} }, ...seedVolume],
      },
    };
  } else {
    // Single-container: default da_boss image handles clone + run + record itself.
    pod = {
      metadata: { name, namespace: NAMESPACE, labels: { app: "daboss-pipeline" }, annotations: { "daboss.run-id": opts.runId } },
      spec: {
        restartPolicy: "Never",
        ...workloadPodSpec({ serviceAccount: opts.serviceAccount }),
        containers: [
          {
            name: "runner",
            image: WORKER_IMAGE,
            imagePullPolicy: "IfNotPresent",
            command: ["node", "dist/pipeline/runner.js"],
            env: [
              { name: "RUN_ID", value: opts.runId },
              { name: "PIPELINE_COMMAND", value: opts.command },
              { name: "WORK_DIR", value: "/work" },
              ...(opts.repoUrl ? [{ name: "PIPELINE_REPO_URL", value: opts.repoUrl }] : []),
              ...(opts.ref ? [{ name: "PIPELINE_REF", value: opts.ref }] : []),
              ...(opts.sha ? [{ name: "PIPELINE_SHA", value: opts.sha }] : []),
              dbEnv,
              ...seedEnv,
              ...paramEnv,
              ...secretEnv,
              ...(opts.gitToken ? [{ name: "GIT_TOKEN", valueFrom: { secretKeyRef: { name: secretName, key: "GIT_TOKEN" } } }] : []),
            ],
            volumeMounts: [{ name: "work", mountPath: "/work" }, ...seedMount],
            resources: taskResources({ requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "1Gi" } }),
          },
        ],
        volumes: [{ name: "work", emptyDir: {} }, ...seedVolume],
      },
    };
  }

  try {
    await api().createNamespacedPod({ namespace: NAMESPACE, body: pod });
    logger.info({ runId: opts.runId, pod: name, image: opts.image || WORKER_IMAGE }, "Launched pipeline runner");
  } catch (err) {
    if (hasSecret) await deleteNamespacedSecretSafe(secretName);
    throw err;
  }
}

/** Whether a failed pod creation was the namespace's ResourceQuota saying "not now"
 *  (HTTP 403 "... is forbidden: exceeded quota: ..."). That is a wait, not a verdict:
 *  the same pod fits once running pods finish. Any other 403 (RBAC, an admission
 *  policy, a LimitRange) is a refusal that waiting won't change. */
export function isQuotaRefusal(err: unknown): boolean {
  const e = err as { code?: number; statusCode?: number; message?: unknown; body?: unknown } | null;
  if (!e || (e.code !== 403 && e.statusCode !== 403)) return false;
  const body = typeof e.body === "string" ? e.body : JSON.stringify(e.body ?? "");
  return /exceeded quota/i.test(`${String(e.message ?? "")} ${body}`);
}

/** The name of the pod that runs pipeline run `runId`. */
const pipelinePodName = (runId: string): string => `daboss-pl-${rfc1123(runId)}`;

/** Whether the pod of pipeline run `runId` exists (in any phase). Tells a launch
 *  that never got as far as creating its pod from one whose pod just hasn't
 *  reported yet. Throws when the cluster can't be asked. */
export async function pipelineRunPodExists(runId: string): Promise<boolean> {
  try {
    await api().readNamespacedPod({ name: pipelinePodName(runId), namespace: NAMESPACE });
    return true;
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code === 404 || e.statusCode === 404) return false;
    throw err;
  }
}

/** The label a Kubernetes Secret in da_boss's namespace must carry before a vault
 *  secret may be set from one of its keys (importSecretKey). */
export const SECRET_IMPORT_LABEL = "daboss.io/secret-import";

export class SecretImportError extends Error {}

/** One key of a Kubernetes Secret in da_boss's own namespace, decoded: the way to set
 *  a vault secret without its value passing through the caller. The Secret must be
 *  labelled SECRET_IMPORT_LABEL=allow, so an import reaches only what an operator
 *  marked for it, never the pods' own credential Secrets. da_boss's app Secret is
 *  refused whatever its labels (it holds the vault key itself). The boss also needs
 *  RBAC `get` on the Secret (grant it by resourceNames). Throws SecretImportError
 *  with a reason that never contains the value. */
export async function importSecretKey(secretName: string, key: string): Promise<string> {
  if (!/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(secretName)) throw new SecretImportError(`'${secretName}' is not a valid Secret name.`);
  if (secretName === APP_SECRET) throw new SecretImportError(`'${secretName}' is da_boss's own Secret and can't be imported.`);
  let secret: k8s.V1Secret;
  try {
    secret = await api().readNamespacedSecret({ name: secretName, namespace: NAMESPACE });
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    const code = e.code ?? e.statusCode;
    if (code === 404) throw new SecretImportError(`No Secret '${secretName}' in namespace '${NAMESPACE}'.`);
    if (code === 403) throw new SecretImportError(`da_boss may not read Secret '${secretName}' in '${NAMESPACE}': grant its service account 'get' on it (by resourceNames).`);
    throw new SecretImportError(`Could not read Secret '${secretName}': ${code ? `HTTP ${code}` : "cluster unreachable"}.`);
  }
  if (secret.metadata?.labels?.[SECRET_IMPORT_LABEL] !== "allow") {
    throw new SecretImportError(`Secret '${secretName}' is not labelled ${SECRET_IMPORT_LABEL}=allow, so it can't be imported.`);
  }
  const b64 = secret.data?.[key];
  if (b64 === undefined) {
    throw new SecretImportError(`Secret '${secretName}' has no key '${key}'. Keys: ${Object.keys(secret.data ?? {}).join(", ") || "(none)"}.`);
  }
  const value = Buffer.from(b64, "base64").toString("utf8");
  if (!value) throw new SecretImportError(`Key '${key}' of Secret '${secretName}' is empty.`);
  return value;
}

async function deleteNamespacedSecretSafe(name: string): Promise<void> {
  try {
    await api().deleteNamespacedSecret({ name, namespace: NAMESPACE });
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 404 && e.statusCode !== 404) logger.warn({ name, err: e }, "Failed to delete pipeline secret");
  }
}

/** Reclaim a user's workspace shard. NOT called on agent-delete — the PVC is
 *  per-USER and shared by all their agents; this is for user offboarding. */
export async function deleteUserWorkspacePvc(userId: string): Promise<void> {
  const name = userWorkspacePvcName(userId);
  try {
    await api().deleteNamespacedPersistentVolumeClaim({ name, namespace: NAMESPACE });
    logger.info({ userId, pvc: name }, "Deleted user workspace PVC");
  } catch (err: unknown) {
    const e = err as { code?: number; statusCode?: number };
    if (e.code !== 404 && e.statusCode !== 404) throw err;
  }
}

/** Terminalize pipeline runs that have nothing driving them.
 *
 *  A run row is inserted before its pod exists, and the pod writes its own terminal
 *  status from inside (pipeline/runner.ts + recorder.ts) — so a non-terminal run is
 *  perfectly normal while its pod is alive, and a boss restart does NOT orphan one.
 *  Two cases leave a row nothing will ever finish:
 *
 *  1. The boss-side launch died between the DB insert and pod creation (`pending`,
 *     no pod). There is no restore path for pending runs, and `hasLandInFlight`
 *     counts them — so an orphaned land run wedges that PR permanently, with both
 *     the Merge button and POST /merge answering 409 and no in-product way to clear
 *     it (2026-09-23: an unbounded registry existence check hung exactly there and
 *     stalled PR #145's land gate until the row was fixed by hand). Reaped only
 *     after ORPHAN_RUN_GRACE_MS and when NO kaniko build is in flight — a phase
 *     whose image is still baking legitimately has no pod yet, and that bake can
 *     run for BUILD_TIMEOUT_MS.
 *  2. The run HAD a pod and the pod went away without recording a result: someone
 *     deleted it, or its node did. Nothing can write the result any more, so the
 *     run would read "running" until case 1's grace ran out (longer while builds
 *     are in flight). A run whose pod this process has seen (pipelinePodsSeen)
 *     and no longer finds is closed at once, saying so. "Seen" rather than the
 *     run's status, because `running` is also written boss-side before a pod
 *     exists (a branch deploy). After a restart nothing has been seen yet and
 *     case 1's rules apply, as before.
 *
 *  `aborted` is deliberate: gateTestBatch acts only on passed/failed, so releasing
 *  the gate never fabricates a verdict. A run that records its own result while a
 *  sweep is deciding keeps it (abortPipelineRunIfUnfinished). */
export async function reapOrphanedPipelineRuns(now = Date.now()): Promise<void> {
  try {
    const open = await queries.getStalePipelineRuns(new Date(now).toISOString());
    if (open.length === 0) { pipelinePodsSeen.clear(); return; }
    const pods = await api().listNamespacedPod({ namespace: NAMESPACE, labelSelector: "app=daboss-pipeline" });
    const driven = new Set(pods.items.map((p) => p.metadata?.annotations?.["daboss.run-id"]).filter(Boolean) as string[]);
    // An agent-managed phase (deploy with `agent: true`) runs in a daboss-agent pod
    // and carries no daboss.run-id, so it looks pod-less from the pipeline side. Add
    // the runs those live agents are driving, or the sweep aborts a running deploy.
    const agentPods = await api().listNamespacedPod({ namespace: NAMESPACE, labelSelector: "app=daboss-agent" }).catch(() => null);
    const liveAgentIds = (agentPods?.items || [])
      .map((p) => p.metadata?.annotations?.["daboss.agent-id"])
      .filter(Boolean) as string[];
    for (const id of await queries.getAgentDrivenRunIds(liveAgentIds)) driven.add(id);
    for (const p of pods.items) notePipelinePodSeen(p);
    // Only unfinished runs can still lose their pod: forget the rest.
    const openIds = new Set(open.map((r) => r.id));
    for (const id of [...pipelinePodsSeen]) if (!openIds.has(id)) pipelinePodsSeen.delete(id);
    const podless = open.filter((r) => !driven.has(r.id));
    if (podless.length === 0) return;
    // Any build in flight → a pod-less pending run may just be waiting on its image.
    // Leave those rather than guess which run the build belongs to.
    const builds = await api().listNamespacedPod({ namespace: NAMESPACE, labelSelector: "app=daboss-build" }).catch(() => null);
    const buildInFlight = Boolean(builds?.items?.length);
    const graceCutoff = now - ORPHAN_RUN_GRACE_MS;
    for (const run of podless) {
      if (pipelinePodsSeen.has(run.id)) {
        const aborted = await queries.abortPipelineRunIfUnfinished(run.id,
          "Aborted: the run's pod no longer exists. It was deleted (or its node went away) before the phase recorded a result.");
        if (aborted) logger.warn({ runId: run.id, phase: run.phase }, "Pipeline run aborted: its pod is gone");
        pipelinePodsSeen.delete(run.id);
        continue;
      }
      if (buildInFlight || new Date(run.created_at).getTime() >= graceCutoff) continue;
      const aborted = await queries.abortPipelineRunIfUnfinished(run.id,
        "Orphaned: no pipeline pod and no build in flight. The boss-side launch died between the DB insert and pod creation, and nothing resumes a pending run — terminalized here so it stops reporting as work in progress and releases any land gate waiting on it.");
      if (aborted) logger.warn({ runId: run.id, phase: run.phase, agentId: run.agent_id }, "Reaped orphaned pipeline run");
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Orphaned pipeline run sweep failed");
  }
}

/** Runs whose pipeline pod this process has seen in the cluster. A run in here whose
 *  pod is no longer listed has lost it (reapOrphanedPipelineRuns). */
const pipelinePodsSeen = new Set<string>();
function notePipelinePodSeen(pod: k8s.V1Pod): void {
  const runId = pod.metadata?.annotations?.["daboss.run-id"];
  if (runId && pod.metadata?.labels?.app === "daboss-pipeline") pipelinePodsSeen.add(runId);
}

/** When a finished pod's last container stopped, from its container statuses; null
 *  when the pod doesn't say (evicted before anything ran). */
export function podFinishedAt(pod: k8s.V1Pod): number | null {
  const times = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]
    .map((cs) => cs.state?.terminated?.finishedAt)
    .filter(Boolean)
    .map((t) => new Date(t as Date | string).getTime())
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : null;
}

/** Finished pipeline pods already dealt with (run recorded, credential secret
 *  deleted) and waiting out their grace, by pod uid → when first seen finished. */
const settledPipelinePods = new Map<string, number>();

/** A finished (Succeeded/Failed) pipeline pod.
 *  At first sight: store what only the pod can still tell us. A run its pod never
 *  recorded (clone failed, image wouldn't start, recorder killed) is failed with the
 *  pod's own reason and log tail BEFORE anything is deleted; if that can't be
 *  stored, the pod is left for the next sweep. Then its credential secret goes.
 *  After config.pipelinePodGraceSeconds: the pod itself is deleted. Until then its
 *  log can still be read from outside. Returns the pod's key while it is kept. */
async function reapFinishedPipelinePod(pod: k8s.V1Pod, now: number): Promise<string | null> {
  const name = pod.metadata!.name!;
  const key = pod.metadata?.uid ?? name;
  if (!settledPipelinePods.has(key)) {
    if (pod.status?.phase === "Failed") await failUnrecordedPipelineRun(pod, await failedContainerLogTail(pod));
    await deleteNamespacedSecretSafe(`${name}-cred`);
    settledPipelinePods.set(key, now);
  }
  const finishedAt = podFinishedAt(pod) ?? settledPipelinePods.get(key)!;
  if (now - finishedAt < config.pipelinePodGraceSeconds * 1000) return key;
  await api().deleteNamespacedPod({ name, namespace: NAMESPACE });
  settledPipelinePods.delete(key);
  logger.info({ pod: name, phase: pod.status?.phase, app: "daboss-pipeline" }, "Reaped finished pod");
  return null;
}

/** Delete pods whose worker has exited (Succeeded/Failed) and their cred secrets.
 *  Also backstops cleanup pods that outlived their self-delete. A finished pipeline
 *  pod is kept for a grace period first (reapFinishedPipelinePod). */
export async function reapFinishedAgentPods(now = Date.now()): Promise<void> {
  try {
    const res = await api().listNamespacedPod({
      namespace: NAMESPACE,
      labelSelector: "app in (daboss-agent,daboss-cleanup,daboss-pipeline)",
    });
    const kept = new Set<string>();
    for (const pod of res.items) {
      const phase = pod.status?.phase;
      const name = pod.metadata?.name;
      const app = pod.metadata?.labels?.app;
      const agentId = pod.metadata?.annotations?.["daboss.agent-id"];
      notePipelinePodSeen(pod);
      if (name && app === "daboss-pipeline" && (phase === "Succeeded" || phase === "Failed")) {
        // One pod's trouble (its run can't be stored right now) must not stop the others.
        try {
          const key = await reapFinishedPipelinePod(pod, now);
          if (key) kept.add(key);
        } catch (err) {
          kept.add(pod.metadata?.uid ?? name);
          logger.warn({ pod: name, err: err instanceof Error ? err.message : String(err) }, "Finished pipeline pod not reaped this sweep");
        }
        continue;
      }
      if (name && (phase === "Succeeded" || phase === "Failed")) {
        await api().deleteNamespacedPod({ name, namespace: NAMESPACE });
        // agent pods carry an ephemeral cred secret
        if (app === "daboss-agent" && agentId) await deleteAgentCredSecret(agentId);
        logger.info({ pod: name, phase, app }, "Reaped finished pod");
        // A FAILED agent pod means the worker died before recording a terminal
        // state — reconcile the agent NOW, with the pod's actual death reason
        // (OOMKilled etc.), instead of waiting for the heartbeat reaper to write
        // a generic "no heartbeat" message that loses the cause.
        if (phase === "Failed" && app === "daboss-agent" && agentId) {
          await reconcileFailedAgentPod(agentId, podFailureReason(pod)).catch((err) =>
            logger.warn({ agentId, err: err instanceof Error ? err.message : String(err) }, "Failed-pod reconcile failed"));
        }
        continue;
      }
      // Self-heal a pod wedged on VOLUME ATTACH: if a per-user workspace disk gets
      // deleted out from under its PVC (e.g. a cost-cleanup sweep of "unattached"
      // disks), every pod stalls in Pending on AttachVolume.Attach failed — forever.
      // Detect it, delete the broken PVC (da_boss recreates a fresh one), drop the
      // pod, and re-queue → fresh workspace + a graceful fresh-session resume.
      if (name && phase === "Pending" && app === "daboss-agent" && agentId) {
        const created = pod.metadata?.creationTimestamp ? new Date(pod.metadata.creationTimestamp).getTime() : Date.now();
        if ((Date.now() - created) / 1000 > 180) { // stuck Pending > 3 min
          const evs = await api().listNamespacedEvent({ namespace: NAMESPACE, fieldSelector: `involvedObject.name=${name}` }).catch(() => null);
          const volFail = (evs?.items || []).some((e) => e.reason === "FailedAttachVolume" || /AttachVolume\.Attach failed|Could not find disk|was not found/i.test(e.message || ""));
          if (volFail) {
            const agent = await queries.getAgent(agentId).catch(() => null);
            const pvcName = agent?.created_by_user_id ? userWorkspacePvcName(agent.created_by_user_id) : null;
            // Multi-Attach ≠ lost disk. If a SIBLING pod (another of this user's
            // agents) legitimately holds the volume on a different node, the disk
            // is fine — deleting the PVC would destroy the live sibling's
            // workspace. Drop only the stuck pod and requeue: the dispatcher's
            // co-location affinity lands the retry on the volume's node.
            const holder = pvcName ? await nodeHoldingPvc(pvcName, name) : null;
            if (holder) {
              logger.warn({ pod: name, agentId, holder }, "Agent pod wedged on Multi-Attach (volume held by a sibling pod) — re-dispatching co-located");
              await api().deleteNamespacedPod({ name, namespace: NAMESPACE, gracePeriodSeconds: 0 }).catch(() => {});
              await deleteAgentCredSecret(agentId).catch(() => {});
              await queries.insertAgentEvent(agentId, "message", { role: "system", content: "♻ Pod couldn't attach the workspace volume (held by another of your agents on a different node) — re-dispatching onto that node. Session history is intact." }).catch(() => {});
              await queries.updateAgentState(agentId, "queued", {}).catch(() => {});
              await queries.notifyAgentQueued(agentId).catch(() => {});
              continue;
            }
            logger.warn({ pod: name, agentId }, "Agent pod wedged on volume attach — recovering: recreate PVC + re-dispatch");
            if (pvcName) {
              await api().deleteNamespacedPersistentVolumeClaim({ name: pvcName, namespace: NAMESPACE }).catch(() => {});
            }
            await api().deleteNamespacedPod({ name, namespace: NAMESPACE, gracePeriodSeconds: 0 }).catch(() => {});
            await deleteAgentCredSecret(agentId).catch(() => {});
            await queries.insertAgentEvent(agentId, "message", { role: "system", content: "⚠ Workspace volume was lost (its disk is gone) — recreating a fresh workspace and re-dispatching. Session history is lost; committed work on the branch is safe." }).catch(() => {});
            await queries.updateAgentState(agentId, "queued", {}).catch(() => {});
            await queries.notifyAgentQueued(agentId).catch(() => {});
          }
        }
      }
    }
    // Forget pods that are gone (deleted by someone else while kept).
    for (const key of [...settledPipelinePods.keys()]) if (!kept.has(key)) settledPipelinePods.delete(key);
  } catch (err: unknown) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Pod reap failed");
  }
}

/** Why a finished pod died, from its container statuses. Keeps the literal
 *  "OOMKilled"/"exit code N" tokens the dispatcher's resource-failure regex
 *  keys on, so a requeue auto-bumps the size. */
/** The first container (init containers included) that exited non-zero. */
function failedContainerName(pod: k8s.V1Pod): string | undefined {
  const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  return statuses.find((cs) => { const t = cs.state?.terminated; return t && t.exitCode !== 0; })?.name;
}

/** Credentials in URLs (an authed clone URL in a git error) never reach the run log. */
export function redactUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

async function failedContainerLogTail(pod: k8s.V1Pod): Promise<string> {
  const container = failedContainerName(pod);
  if (!container || !pod.metadata?.name) return "";
  const log = await api()
    .readNamespacedPodLog({ name: pod.metadata.name, namespace: NAMESPACE, container, tailLines: 30 })
    .catch(() => "");
  return typeof log === "string" ? log : "";
}

/** A pipeline pod that went Failed before its runner/recorder wrote a verdict (the
 *  clone init container failed, the toolchain image wouldn't run, the recorder was
 *  OOM-killed…) leaves its run pending: nothing else ever finishes it, and the
 *  orphan sweep only aborts it after ORPHAN_RUN_GRACE_MS with a reason that hides
 *  the real one. Fail it now, with the pod's own cause and log tail. A run the pod
 *  already recorded (terminal) is left alone. */
export async function failUnrecordedPipelineRun(pod: k8s.V1Pod, logTail = ""): Promise<boolean> {
  const runId = pod.metadata?.annotations?.["daboss.run-id"];
  if (!runId) return false;
  const run = await queries.getPipelineRun(runId);
  if (!run || !["pending", "running"].includes(run.status)) return false;
  const reason = podFailureReason(pod);
  const log = redactUrlCredentials(
    `Pipeline pod failed before recording a result: ${reason}${logTail ? `\n\n${logTail.trimEnd()}` : ""}`
  );
  await queries.updatePipelineRun(runId, { status: "failed", log, completed: true });
  logger.warn({ runId, pod: pod.metadata?.name, reason }, "Pipeline run failed with its pod");
  return true;
}

export function podFailureReason(pod: k8s.V1Pod): string {
  const statuses = [...(pod.status?.containerStatuses ?? []), ...(pod.status?.initContainerStatuses ?? [])];
  for (const cs of statuses) {
    const t = cs.state?.terminated ?? cs.lastState?.terminated;
    if (t && (t.exitCode !== 0 || t.reason === "OOMKilled")) {
      const reason = t.reason && t.reason !== "Error" ? `${t.reason} ` : "";
      return `container ${cs.name} ${reason}(exit code ${t.exitCode})`;
    }
  }
  return pod.status?.reason || "unknown failure";
}

const RESOURCE_DEATH = /OOMKilled|Evicted|out of memory|exit code 137/i;

/** The worker died without recording a terminal state (its pod went Failed).
 *  Resource deaths below XL self-heal: requeue, and the dispatcher bumps the
 *  size one up off the reason we record here. Everything else parks as paused
 *  with the real cause; a dead REVIEWER also closes out its review so the
 *  reviewed agent can't stick on "In review" forever. */
async function reconcileFailedAgentPod(agentId: string, reason: string): Promise<void> {
  const agent = await queries.getAgent(agentId);
  if (!agent || !["running", "waiting_permission", "waiting_input"].includes(agent.state)) return;
  const size = normalizeSize(agent.size);
  if (RESOURCE_DEATH.test(reason) && size && size !== "xl") {
    await queries.updateAgentState(agentId, "queued", { error_message: `Pod failed: ${reason}` });
    await queries.insertAgentEvent(agentId, "state_change", { from: agent.state, to: "queued" });
    await queries.insertAgentEvent(agentId, "message", {
      role: "system",
      content: `⚠ Pod died: ${reason}. Re-dispatching automatically at the next size up.`,
    });
    await queries.notifyAgentQueued(agentId);
    logger.warn({ agentId, reason, size }, "Agent pod died on resources — requeued for a size bump");
  } else {
    await queries.updateAgentState(agentId, "paused", {
      error_message: `Pod failed: ${reason}. Reconciled to paused; resume to continue.`,
    });
    await queries.insertAgentEvent(agentId, "state_change", { from: agent.state, to: "paused" });
    await queries.insertAgentEvent(agentId, "message", {
      role: "system",
      content: `⚠ Pod failed: ${reason} — reconciled to **paused**. Resume to continue.`,
    });
    await queries.interruptReviewForDeadReviewer(agentId, `its pod failed: ${reason}`).catch(() => {});
    logger.warn({ agentId, reason }, "Agent pod failed — reconciled to paused");
  }
}
