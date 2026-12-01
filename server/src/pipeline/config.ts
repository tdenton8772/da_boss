/**
 * .daboss/pipeline.yaml — the domain-neutral automation contract. A repo declares
 * named PHASES; each is just a command plus what to inject and how to gate it.
 * da_boss knows nothing about terraform/ansible/mix/gcloud — those are strings.
 *
 * The runner contract (env in, exit + artifact out) is the universal CI/Unix one:
 *  - inputs:  `requires` (named vault secrets) + `params` are injected as ENV.
 *  - outputs: exit code = verdict; stdout streamed; $DABOSS_ARTIFACT file (or
 *             stdout) = the human-review artifact (a plan, a diff, --check output).
 *  - `command` is a shell script run by its own `sh -c`: the status it ends with
 *    (its last command's, or an `exit N`) is the verdict, and is recorded however
 *    the script ends (see phaseWrapperCommand in agent/pod-dispatcher.ts).
 */
import { parse as parseYaml } from "yaml";

/** A backing service the phase needs (e.g. a test database) — runs alongside the
 *  task as a native sidecar on the same localhost. Domain-neutral: any image. */
/** How to build a toolchain image from a Dockerfile in the repo, if it isn't in the
 *  registry yet. Keeps image DEFINITIONS in the repo (neutral) and self-bootstraps:
 *  da_boss builds `image` from `<context>/Dockerfile` (kaniko) when it's missing, and
 *  reuses it when it's present — `image`'s tag is the cache key. */
export interface ImageBuild {
  context: string; // Dockerfile context dir in the repo (e.g. "images/elixir-test")
  dockerfile?: string; // path relative to context (default "Dockerfile")
}

export interface PipelineService {
  image: string;
  build?: ImageBuild; // build `image` from the repo if it's missing (YAML: string context or { context, dockerfile })
  name?: string; // container name (default svc-N)
  port?: number; // if set, the task waits for localhost:<port> before running
  env?: Record<string, string>;
}

export interface PipelinePhase {
  command: string;
  image?: string; // toolchain image to run in (e.g. google/cloud-sdk); default: da_boss
  build?: ImageBuild; // build `image` from the repo if it's missing (YAML: string context or { context, dockerfile })
  requires?: string[]; // named secrets → injected as env vars
  params?: Record<string, string>; // static env params
  gate?: "human" | "auto"; // "human" → the run waits for an approve click
  only_ref?: string; // guardrail: phase may only run on this ref (e.g. deploy → main)
  adapter?: string; // optional richer handling (e.g. "terraform"); default generic
  lease?: { kind: string; ref: string }; // optional concurrency lease (e.g. tf_state)
  services?: PipelineService[]; // backing services (e.g. postgres for mix test)
  // Pod size for the phase's task container: a t-shirt size (s|m|l|xl) from the
  // same presets as agent pods (DABOSS_SIZE_PRESETS / admin settings). Lets a
  // phase that runs work in parallel request the CPU it uses, so the scheduler
  // (and a node autoscaler) places it honestly. Absent: the default task size.
  size?: "s" | "m" | "l" | "xl";
  // Minutes the phase may run before its run is failed as timed out. Absent: the
  // global limit (PIPELINE_TIMEOUT_MINUTES, 60). Applies to a phase that runs in its
  // own `image` (the recorder enforces it); see pipelineWarnings.
  timeout_minutes?: number;
  // k8s ServiceAccount the phase's pod runs as — the identity seam. A deploy phase
  // names a Workload-Identity-bound KSA so it can auth to GCP; default phases use
  // the namespace default. da_boss never bakes in an identity — the repo config does.
  service_account?: string;
  // How an approved (gate: human) run of this phase executes.
  //   true  — a MANAGED deploy agent runs the command on da_boss's agent-capable image
  //           (config: deployAgentImage, NOT the phase's `image`): it streams live, digs out
  //           the real error and rolls back on failure, and CLAIMS the merged changes it
  //           ships, so they show "Deployed".
  //   false — a plain pod runs the command on the phase's `image`: exit code = verdict, no
  //           narration or rollback, and merged changes are NOT marked deployed.
  // DEFAULT: true for the phase named `deploy` (fail closed: a deploy is tracked unless
  // you opt out with `agent: false`); false for every other phase. A defaulted `deploy`
  // falls back to a plain pod if da_boss has no deploy-agent image; an explicit
  // `agent: true` refuses instead.
  agent?: boolean;
  // Whether `agent` was written in the file (vs. defaulted) — see above.
  agent_explicit?: boolean;
  // Boss-triggered recurrence: "nightly" runs the phase on main roughly once every
  // 24h with no human trigger (e.g. a data-snapshot or drift-check phase). The
  // phase failing IS the alert — no extra config.
  schedule?: "nightly";
  // Inject the named phase's LATEST PASSED artifact as a file; the command reads
  // it at $DABOSS_SEED. How to consume it (psql restore, diff input, …) is the
  // command's business — da_boss just delivers bytes. E.g. a test phase declares
  // artifact_from: snapshot to seed its service DB with last night's sample.
  artifact_from?: string;
  // Deliver this phase's latest PASSED artifact into every AGENT pod for the
  // repo as the $DABOSS_SEED file — so agents work against real data (e.g. a
  // nightly DB snapshot) instead of improvising blank databases. At most one
  // phase per pipeline should set this; the first declaring phase wins.
  expose_to_agents?: boolean;
  // Run this phase by itself when the named phase PASSES on TRUSTED_REF (e.g. `after: deploy` on a phase
  // that publishes the same build somewhere else). The earlier phase's approval covers it: an `after`
  // phase is never gated on its own. Only TRUSTED_REF's pipeline file can set it (applyTrustedPolicy).
  after?: string;
  // Hand this phase's `requires` secrets to runs on refs other than TRUSTED_REF too.
  // Off by default: a branch's command is whatever the branch says, so any secret it
  // gets is readable by whoever (or whatever agent) wrote the branch. Only honoured
  // when TRUSTED_REF's pipeline declares it (see applyTrustedPolicy).
  branch_secrets?: boolean;
  // Run this phase on every push to TRUSTED_REF, at the pushed commit, with no person: main-watch
  // starts it with the repo's tests. Only where da_boss's own setting for the repo allows it
  // (deploy approval 'not_required', set by an admin; see pipeline/approval.ts): a repo's file can't
  // grant itself that. One run of it at a time per repo; a head main has moved past before it
  // starts is skipped. Only TRUSTED_REF's file can set it (applyTrustedPolicy).
  on_push?: boolean;
  // With on_push: start only once these test phases passed on the same commit (none listed: at once).
  needs?: string[];
}

/** Repo-declared agent policy — the repo's side of the permission contract. */
export interface AgentPolicy {
  // Tool names agents may use on this repo WITHOUT a permission round-trip
  // (e.g. the repo's own read-only MCP tools like a knowledge-base search).
  // Repo-declared trust: whoever can merge to the repo already controls its
  // pipeline commands and .mcp.json servers, so they may also mark tools safe.
  // NEVER applied to review agents (same gate as .mcp.json loading).
  auto_approve_tools?: string[];
}

export interface Pipeline {
  version?: number;
  phases: Record<string, PipelinePhase>;
  agents?: AgentPolicy;
}

export const PIPELINE_PATH = ".daboss/pipeline.yaml";

/** The longest `timeout_minutes` a phase may ask for (a day). */
export const MAX_PHASE_TIMEOUT_MINUTES = 24 * 60;

/** A phase is a PR-gating test phase if it's named `test` or `test-<suite>`
 *  (e.g. test-elixir, test-web). All of a repo's test phases must pass to gate a
 *  PR / land — so a repo can split suites by toolchain into separate phases. */
/** The phase da_boss treats as "the deploy": it runs as a managed agent by default. */
export const DEPLOY_PHASE = "deploy";

export function isTestPhase(name: string): boolean {
  return name === "test" || name.startsWith("test-");
}

function asStringArray(v: unknown, where: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`${where} must be a list of strings`);
  }
  return v as string[];
}

function asStringMap(v: unknown, where: string): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${where} must be a map`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = String(val);
  return out;
}

/** Normalize a `build:` field — accepts a string (the Dockerfile context) or
 *  `{ context, dockerfile }` — into an ImageBuild. */
function parseBuild(v: unknown, where: string): ImageBuild | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") {
    if (!v.trim()) throw new Error(`${where}.build (context) must be non-empty`);
    return { context: v };
  }
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const b = v as Record<string, unknown>;
    if (typeof b.context !== "string" || !b.context.trim()) throw new Error(`${where}.build needs a 'context'`);
    return { context: b.context, dockerfile: typeof b.dockerfile === "string" ? b.dockerfile : undefined };
  }
  throw new Error(`${where}.build must be a string (context) or { context, dockerfile }`);
}

/** Parse + validate a pipeline definition. Throws with a clear message on bad input. */
export function parsePipeline(yamlText: string): Pipeline {
  const doc = parseYaml(yamlText) as unknown;
  if (typeof doc !== "object" || doc === null) throw new Error("pipeline must be a mapping");
  const d = doc as { version?: unknown; phases?: unknown; agents?: unknown };
  if (typeof d.phases !== "object" || d.phases === null || Array.isArray(d.phases)) {
    throw new Error("pipeline.phases must be a map of phase name → phase");
  }

  const phases: Record<string, PipelinePhase> = {};
  for (const [name, raw] of Object.entries(d.phases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) throw new Error(`phase '${name}' must be a mapping`);
    const p = raw as Record<string, unknown>;
    if (typeof p.command !== "string" || !p.command.trim()) {
      throw new Error(`phase '${name}' needs a non-empty 'command'`);
    }
    if (p.gate !== undefined && p.gate !== "human" && p.gate !== "auto") {
      throw new Error(`phase '${name}'.gate must be 'human' or 'auto'`);
    }
    let lease: PipelinePhase["lease"];
    if (p.lease !== undefined) {
      const l = p.lease as Record<string, unknown>;
      if (typeof l?.kind !== "string" || typeof l?.ref !== "string") {
        throw new Error(`phase '${name}'.lease needs { kind, ref }`);
      }
      lease = { kind: l.kind, ref: l.ref };
    }
    let services: PipelineService[] | undefined;
    if (p.services !== undefined) {
      if (!Array.isArray(p.services)) throw new Error(`phase '${name}'.services must be a list`);
      services = p.services.map((s, i) => {
        const sv = s as Record<string, unknown>;
        if (typeof sv?.image !== "string" || !sv.image.trim()) throw new Error(`phase '${name}'.services[${i}] needs an 'image'`);
        return {
          image: sv.image,
          build: parseBuild(sv.build, `phase '${name}'.services[${i}]`),
          name: typeof sv.name === "string" ? sv.name : undefined,
          port: typeof sv.port === "number" ? sv.port : undefined,
          env: asStringMap(sv.env, `phase '${name}'.services[${i}].env`),
        };
      });
    }
    phases[name] = {
      command: p.command,
      image: typeof p.image === "string" ? p.image : undefined,
      build: parseBuild(p.build, `phase '${name}'`),
      requires: asStringArray(p.requires, `phase '${name}'.requires`),
      params: asStringMap(p.params, `phase '${name}'.params`),
      gate: (p.gate as "human" | "auto") ?? "auto",
      only_ref: typeof p.only_ref === "string" ? p.only_ref : undefined,
      adapter: typeof p.adapter === "string" ? p.adapter : undefined,
      lease,
      services,
      service_account: typeof p.service_account === "string" ? p.service_account : undefined,
      size: p.size === undefined ? undefined : (() => {
        if (typeof p.size !== "string" || !["s", "m", "l", "xl"].includes(p.size)) {
          throw new Error(`phase '${name}'.size must be one of s, m, l, xl`);
        }
        return p.size as "s" | "m" | "l" | "xl";
      })(),
      timeout_minutes: p.timeout_minutes === undefined ? undefined : (() => {
        const t = p.timeout_minutes;
        if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > MAX_PHASE_TIMEOUT_MINUTES) {
          throw new Error(`phase '${name}'.timeout_minutes must be a whole number of minutes from 1 to ${MAX_PHASE_TIMEOUT_MINUTES}`);
        }
        return t;
      })(),
      agent: (() => {
        if (p.agent !== undefined && typeof p.agent !== "boolean") {
          throw new Error(`phase '${name}'.agent must be true or false`);
        }
        return p.agent === undefined ? name === DEPLOY_PHASE : (p.agent as boolean);
      })(),
      agent_explicit: p.agent !== undefined,
      schedule: p.schedule === undefined ? undefined : (() => {
        if (p.schedule !== "nightly") throw new Error(`phase '${name}'.schedule must be "nightly"`);
        return "nightly" as const;
      })(),
      artifact_from: p.artifact_from === undefined ? undefined : (() => {
        if (typeof p.artifact_from !== "string" || !p.artifact_from.trim()) {
          throw new Error(`phase '${name}'.artifact_from must be a phase name`);
        }
        return p.artifact_from;
      })(),
      expose_to_agents: p.expose_to_agents === true,
      branch_secrets: p.branch_secrets === true,
      after: p.after === undefined ? undefined : (() => {
        if (typeof p.after !== "string" || !p.after.trim()) throw new Error(`phase '${name}'.after must be a phase name`);
        return p.after;
      })(),
      on_push: (() => {
        if (p.on_push !== undefined && typeof p.on_push !== "boolean") throw new Error(`phase '${name}'.on_push must be true or false`);
        return p.on_push === true;
      })(),
      needs: asStringArray(p.needs, `phase '${name}'.needs`),
    };
  }
  for (const [name, ph] of Object.entries(phases)) {
    if (ph.after && (!phases[ph.after] || ph.after === name)) {
      throw new Error(`phase '${name}'.after names unknown phase '${ph.after}'`);
    }
    if (ph.on_push && isTestPhase(name)) {
      throw new Error(`phase '${name}'.on_push: test phases already run on every push to ${TRUSTED_REF}`);
    }
    if (ph.on_push && ph.gate === "human") {
      throw new Error(`phase '${name}' sets both on_push and gate: human: a phase that waits for a person can't start on a push`);
    }
    if (ph.on_push && ph.after) {
      throw new Error(`phase '${name}' sets both on_push and after: choose one trigger`);
    }
    if (ph.needs && !ph.on_push) {
      throw new Error(`phase '${name}'.needs only applies with on_push: true`);
    }
    for (const need of ph.needs ?? []) {
      if (!phases[need] || !isTestPhase(need)) {
        throw new Error(`phase '${name}'.needs names '${need}', which is not a test phase of this pipeline (test or test-*)`);
      }
    }
    if (ph.artifact_from && !phases[ph.artifact_from]) {
      throw new Error(`phase '${name}'.artifact_from names unknown phase '${ph.artifact_from}'`);
    }
  }
  if (!Object.keys(phases).length) throw new Error("pipeline has no phases");

  let agents: AgentPolicy | undefined;
  if (d.agents !== undefined) {
    if (typeof d.agents !== "object" || d.agents === null || Array.isArray(d.agents)) {
      throw new Error("pipeline.agents must be a mapping");
    }
    const a = d.agents as Record<string, unknown>;
    agents = { auto_approve_tools: asStringArray(a.auto_approve_tools, "agents.auto_approve_tools") };
  }

  return { version: typeof d.version === "number" ? d.version : undefined, phases, agents };
}


/** The ref whose pipeline file is trusted for privileges (secrets, identity, gates). */
export const TRUSTED_REF = "main";

/** A phase as it may run on `ref`. The pipeline file lives in the repo, so on any ref
 *  but TRUSTED_REF it is written by whoever pushed that branch (a person, or an agent
 *  that may have been steered by what it read). The branch decides WHAT runs (command,
 *  image, build, params, size, services, lease); TRUSTED_REF's file decides what it is
 *  ALLOWED to have: secrets (`requires`), its identity (`service_account`), `only_ref`,
 *  `gate`, `agent`, `adapter`, `artifact_from` and `expose_to_agents`.
 *  - A phase TRUSTED_REF doesn't declare gets none of those privileges.
 *  - Secrets reach a branch run only when TRUSTED_REF's phase sets branch_secrets: true, or a
 *    person explicitly approved running this branch (opts.personApprovedBranch).
 *  - The branch may only ADD restrictions: a stricter only_ref, or gate: human. */
export function applyTrustedPolicy(
  branch: PipelinePhase,
  trusted: PipelinePhase | undefined,
  ref: string | undefined,
  opts?: { personApprovedBranch?: boolean }
): PipelinePhase {
  if (ref === undefined || ref === TRUSTED_REF) return branch;
  // A person explicitly chose to run THIS branch with the phase's privileges (e.g. "deploy
  // this branch to staging"): their click is the approval for its secrets. The privileges
  // are still TRUSTED_REF's, not whatever the branch names.
  const secretsAllowed = !!trusted && (trusted.branch_secrets === true || opts?.personApprovedBranch === true);
  const gate: "human" | "auto" = trusted?.gate === "human" || branch.gate === "human" ? "human" : "auto";
  return {
    ...branch,
    requires: secretsAllowed ? (trusted!.requires ?? []) : [],
    service_account: trusted?.service_account,
    only_ref: trusted?.only_ref ?? branch.only_ref,
    gate,
    agent: trusted?.agent ?? false,
    agent_explicit: trusted?.agent_explicit ?? false,
    adapter: trusted?.adapter,
    artifact_from: trusted?.artifact_from,
    expose_to_agents: trusted?.expose_to_agents ?? false,
    branch_secrets: trusted?.branch_secrets ?? false,
    after: trusted?.after,
    on_push: trusted?.on_push ?? false,
    needs: trusted?.needs,
  };
}

/** Advice for the pipeline builder: settings that parse fine but probably don't do what
 *  the author expects. Never blocks a pipeline. */
export function pipelineWarnings(p: Pipeline): string[] {
  const out: string[] = [];
  for (const [name, ph] of Object.entries(p.phases)) {
    if (name === DEPLOY_PHASE && !ph.agent) {
      out.push(`'${name}' has agent: false: it runs as a plain pod (exit code only, no live narration or rollback), and merged changes will NOT be marked Deployed.`);
    }
    if (ph.agent && ph.gate !== "human") {
      out.push(`'${name}' runs as an agent only when a person approves it: add gate: human, or the agent setting has no effect.`);
    }
    if (ph.agent && ph.image) {
      out.push(`'${name}' runs as an agent, so its image (${ph.image}) is ignored: the deploy agent uses da_boss's deploy-agent image.`);
    }
    if (ph.on_push && ph.agent) {
      out.push(`'${name}' runs on push as a plain pod: on_push doesn't dispatch a deploy agent (no live narration or rollback), and merged changes are NOT marked Deployed. Add agent: false to say so.`);
    }
    if (ph.on_push) {
      out.push(`'${name}' runs on push only on a repo whose deploy approval an admin has set to 'not_required' in da_boss; elsewhere main-watch doesn't start it.`);
    }
    if (ph.timeout_minutes !== undefined && (ph.agent || !ph.image)) {
      out.push(`'${name}' sets timeout_minutes, which only applies to a phase that runs as a plain pod in its own image: ${ph.agent ? "this one runs as an agent" : "add an image"}, or the limit has no effect.`);
    }
  }
  return out;
}
