# da_boss

An open-source control plane for fleets of [Claude Code](https://docs.anthropic.com/en/docs/claude-code) agents. Built on the `@anthropic-ai/claude-agent-sdk`.

da_boss runs each agent in its own Kubernetes pod on the dispatching user's own Claude credentials, then shepherds the agent's work through a full change lifecycle: branch → draft PR → tests → agent-driven code review → gated merge → gated deploy. A supervisor watches everything, unsticks stuck agents, sizes pods, heals dead ones, and re-tests `main` when it moves.

It is domain-neutral: da_boss knows nothing about your application. Target repos declare their own toolchain and pipeline in a `.daboss/` directory, and deploy identity is injected via service accounts — never baked in.

## How it works

```
Browser (React)  ──REST + WebSocket──▶  Boss (Express :3847)  ──▶  Kubernetes API
MCP clients      ──POST /mcp────────▶       │                        ├─ agent pods (1 per agent, per-user creds + workspace PVC)
                                            │                        ├─ pipeline pods (tests, deploys)
                                        Postgres  ◀──LISTEN/NOTIFY── ├─ kaniko pods (image builds)
                                            │                        └─ optional native sidecar (heartbeat, git telemetry, leases)
                                       Supervisor (cron + dispatch queue)
```

- **One pod per agent.** The worker (`server/src/worker/`) clones the target repo into a per-user workspace volume, runs the SDK loop, and on each turn end auto-commits, pushes, and opens/updates a draft PR. Permissions, steering commands, and live events flow between pod and boss exclusively through Postgres LISTEN/NOTIFY — no shared memory.
- **Per-user everything.** Each user stores their own Claude credential (API key or OAuth token) and git token, encrypted at rest (AES-256-GCM). Agents run and bill on the credentials of whoever dispatched them.
- **The pipeline is the repo's contract.** A repo declares phases in `.daboss/pipeline.yaml` (exit code = verdict, stdout streamed, artifact file for human review). da_boss just runs them.

## Features

**Agents**
- Create agents with a prompt, repo/ref, model, priority, budget, turn limit, and pod size — or adopt an existing PR/branch
- Built-in templates: PR Adopter, Code Reviewer, Test Writer, Bug Fixer, Refactorer, Doc Writer
- Real-time message streaming, tool-permission dialogs, plan-mode review (approve/reject with feedback), file upload into the pod, activity traces linking every related run and child agent
- T-shirt pod sizes (s/m/l/xl) with supervisor auto-sizing and automatic size bump-up after OOM kills
- Input queue: messages sent while an agent is busy combine and deliver on the next turn

**Change lifecycle**
- Auto-commit + draft PR per agent branch; PR-gating test phases run on demand or on completion (opt-in)
- On-demand review agents that read the diff and return a verdict: `merge`, `fix`, or `hold` — with a merge-anyway override guard in the UI
- Land gate: merge rebases the branch on `main`, re-runs tests, and merges only on green (409 on conflict — the agent resolves it)
- Branch deploys to staging that bypass the main-only gate, run by a conversable deploy agent whose outcome feeds back to the originating change
- Main watcher: re-runs test phases when `main` moves outside da_boss (manual merges included), pinned to the head commit; optional push coalescing, a parallel-phase cap and GitHub commit statuses
- Scheduled (`nightly`) phases with artifact seeding — e.g. a nightly DB snapshot whose artifact seeds test phases and agent pods

**Governance & safety**
- Tool policy shared by boss and pod worker: auto-approves safe tools, escalates risky ones to the UI (`auto`/`ask`/`strict` per agent)
- Advisory semantic freeze-leases: a native sidecar computes the symbol-level blast radius of each agent's edits (git diff + universal-ctags + git grep) and flags agents that trample each other's functions
- Token budgets (daily/monthly) with priority-tier enforcement; per-agent USD budgets and turn limits
- Audit log of all agent actions with user and IP

**Multi-user**
- Local auth (scrypt, first registered user becomes admin) or provider-neutral OIDC (JWKS or static key, configurable claims, role/access gates, pending-approval holding pen)
- Encrypted per-user credential vaults plus named secrets that pipeline phases request by name
- One-click offboarding: kills agents, deletes remote branches and the workspace volume, wipes credentials, tombstones the identity

**Operations**
- Supervisor cron: stuck detection, stale permission resolution, Claude-powered evaluation of idle/completed agents, steer/block of off-track agents
- Self-healing: heartbeat reaper for dead pods, OOM reason capture, lost-volume recovery with graceful fresh-resume
- MCP server (20 tools) so other agents can drive da_boss; scoped API tokens for headless access
- Push notifications via [ntfy.sh](https://ntfy.sh); Claude account usage widget (5h/7d windows)
- 287 offline tests (vitest + pg-mem in-memory Postgres)

## Quick start (local development)

Requires Node 22, Postgres, and a Claude credential (Claude subscription OAuth token or Anthropic API key).

```bash
git clone <repo-url> da_boss && cd da_boss
npm install
cp .env.example .env
# In .env, set at minimum:
#   DATABASE_URL=postgres://daboss:daboss@localhost:5432/daboss
#   SESSION_SECRET=$(openssl rand -base64 32)
#   DABOSS_CIPHER_KEY=$(openssl rand -base64 32)   # encrypts user credentials at rest

npm run dev     # server on :3847, Vite UI on :3848
npm run test    # 287 tests, fully offline (pg-mem)
npm run build   # production build (server tsc + ui vite)
```

Open the UI, register — the **first registered user becomes admin** — then add your Claude credential and git token under Settings. Agents run on *your* stored credentials.

In dev mode agents execute in-process on the host (`AGENT_EXECUTION=inprocess`). This is fine for trying it out, but the in-process runner manages `claude` processes via the host process table and can interfere with unrelated Claude sessions. **Run agents in Kubernetes for real use.**

## Deploying to Kubernetes

The `Dockerfile` builds a single image containing the boss, the pod worker, the sidecar, and the supervisor — pods differ only by `command`. A deployment needs:

1. **Postgres** (StatefulSet or managed).
2. **The boss Deployment** with `AGENT_EXECUTION=pod`, `AGENT_SIDECAR=on`, `WORKER_IMAGE=<this image>`, `POD_NAMESPACE`, and a ServiceAccount allowed to create/delete pods, secrets (ephemeral per-agent credentials), and PVCs (per-user workspaces) in its namespace.
3. Optionally the **supervisor as its own Deployment** (`command: node dist/orchestrator/index.js`).
4. For repo-declared image builds, a **kaniko build identity** with push access to your registry (`DABOSS_BUILD_SERVICE_ACCOUNT`); without it, agents fall back to the generic base image.

Cluster manifests are environment-specific and not committed, but **[`k8s/gke/RUNBOOK.md`](k8s/gke/RUNBOOK.md)** walks an end-to-end GKE deployment — Artifact Registry, secrets, Postgres, control plane, network policies, reverse-proxy wiring, and the least-privilege build/deploy identities. [`k8s/gke/deploy-manager-prompt.md`](k8s/gke/deploy-manager-prompt.md) documents the deploy-agent setup.

## Configuring a target repo

Everything a repo needs lives in its own `.daboss/` directory.

### `.daboss/agent.Dockerfile` — agent toolchain

Declare what agents working on this repo need installed:

```dockerfile
FROM ${DABOSS_BASE}
# daboss-hash-include: mix.lock
RUN apt-get update && apt-get install -y elixir ...
```

da_boss builds it once with kaniko, content-addressed by hash of the base image + Dockerfile (+ any `daboss-hash-include` files), and runs the repo's agents in it. Named build targets in the same file act as per-agent **toolchain flavors**. Falls back to the generic base image on any failure.

### `.daboss/pipeline.yaml` — phases

```yaml
phases:
  test:                      # "test" / "test-*" phases gate PRs
    command: mix test
    image: daboss-elixir-test:1.18
    services:                # backing services as localhost sidecars
      - image: postgres:16
        port: 5432
        env: { POSTGRES_PASSWORD: postgres }
  deploy:
    command: ./deploy.sh
    only_ref: main           # main-only
    gate: human              # requires approval in the UI
    # agent: true is the default for `deploy` (see below)
    service_account: deployer  # Workload-Identity-bound KSA — identity is injected, never baked in
    requires: [gcp-sa]       # named vault secrets injected as env
```

**`agent`: how an approved (`gate: human`) run executes.**

| `agent` | Runs as | What you get |
| --- | --- | --- |
| `true` | a deploy-manager agent on da_boss's deploy-agent image (`DABOSS_DEPLOY_AGENT_IMAGE`; the phase's `image` is ignored) | live narration; on failure it finds the real error and rolls back; it claims the merged changes it ships, so they show **Deployed** |
| `false` | a plain pod on the phase's `image` | exit code = verdict, nothing else; merged changes are **not** marked deployed |

It defaults to `true` for the phase named `deploy` (fail closed: deploys are tracked unless you write `agent: false`) and to `false` for every other phase. If da_boss has no deploy-agent image, a defaulted `deploy` runs as a plain pod; an explicit `agent: true` refuses instead. The pipeline builder shows each phase's value and warns about an untracked deploy.

Other phase fields: `on_push` / `needs` (run on every push to main; see Deploy approval below), `build` (kaniko-build the image from the repo), `size` (`s`|`m`|`l`|`xl`: the task container's CPU/memory from the size presets, for a phase that runs work in parallel), `timeout_minutes` (how long the phase may run before its run is failed as timed out; default: the global `PIPELINE_TIMEOUT_MINUTES`, 60; applies to a phase that runs as a plain pod in its own `image`), `params`, `adapter`, `lease` (phase concurrency, e.g. terraform state), `schedule: nightly`, `artifact_from` (inject another phase's latest passed artifact at `$DABOSS_SEED`), `expose_to_agents` (deliver that artifact into every agent pod for the repo).

**Privileges come from `main`'s pipeline file, never a branch's.** The file lives in the repo, so on any other ref it says whatever that branch (or the agent that wrote it) says. A branch run uses the branch's `command`, `image`, `build`, `params`, `size`, `services` and `lease`. Its `requires` (secrets), `service_account`, `only_ref`, `gate`, `agent`, `adapter`, `artifact_from` and `expose_to_agents` are taken from the same-named phase on `main`. A phase that `main` doesn't declare gets none of them. A branch may only add restrictions (a stricter `only_ref`, or `gate: human`). Secrets aren't handed to branch runs at all unless `main`'s phase sets `branch_secrets: true`, or a person explicitly deploys that branch (e.g. to staging). Even then they're `main`'s secrets, not the branch's list.

**Deploy approval is set in da_boss, per repo, by an admin: never in the repo.** A `gate:` in the pipeline file can be removed by anyone who can push to `main`, so the file may only ask for *more* approval than the repo's setting, never less. Settings → Deploy approval:

| Repo's deploy approval | What runs without a person |
| --- | --- |
| `required` (the default, for every repo not listed, new ones included) | only its test phases (`test`, `test-*`). Every other phase waits for a person's approval, whatever its `gate:` says, including a `schedule:` phase. An `after:` phase runs only after a run a person approved. `on_push` phases don't run. An API token can't start a deploy (MCP `deploy_branch`) |
| `not_required` | what the phases' own `gate:` allows, as before. `on_push` phases run when `main` moves. A token can start a deploy if its deploy repos include the repo |

Changes are admin-only and audited (`repo_policy.set` / `repo_policy.clear`). Approving a run is always a signed-in person's click; an API token never approves. What it can't see: da_boss can't tell from a command what it does, so a phase named `test-*` runs without a person at either setting, whatever its command.

**`on_push: true`: a phase that runs on every push to `main`, with no person** (a website's deploy, say). Only on a repo at `not_required`. main-watch starts it at the pushed commit, with the tests; `needs: [test, test-web]` makes it wait until those test phases pass on that same commit (a failure means it doesn't run). One run of it at a time per repo; if `main` has moved on before it starts, that head's run is skipped. Its result is a `daboss/<phase>` commit status like the tests'. It can't be a test phase, or set `gate: human` or `after:`. It runs as a plain pod (no deploy agent). Only `main`'s file can set it.

**API tokens can be limited to deploy repos.** A token minted with a list of deploy repos can start deploys only on those (an empty list: none), and can still open changes and request reviews anywhere. A token minted without a list isn't limited (tokens minted before the list existed keep working as they did).

The runner contract is deliberately dumb: env in, **exit code = verdict**, stdout streamed to the UI, and a file at `$DABOSS_ARTIFACT` becomes the human-review artifact. A live-validated builder for this file is in the UI (Settings → Pipeline).

**`command` is a shell script, run by its own `sh -c` in the repo's checkout.** It can be one line or several (a YAML block), and the status it ends with is the verdict: the last command's status, or whatever it passes to `exit`. `exit`, `set -e` and `exec` behave as in any script, for example `command: npm ci && npm test || exit 1`. However the script ends (an `exit`, a step that fails under `set -e`, a syntax error), da_boss records that status and the run finishes; nothing after an `exit` runs. A phase with an `image` gets `sh` from that image, so the image must have one.

## The change lifecycle

```
agent works on branch ──▶ draft PR ──▶ test phases ──▶ review agent ──▶ verdict: merge | fix | hold
                                                                            │
        merge (land gate): rebase on main ──▶ re-test ──▶ merge on green ◀──┘ (hold/fix require explicit override)
                                                │
                     deploy phase on main (gate: human) ──▶ deploy agent ──▶ outcome fed back to the change
```

The Reviews page is the shared queue across all developers: deploys awaiting approval and changes awaiting merge, grouped by repo. Branch deploys to staging are available per-agent when you need to validate before merging.

## MCP server

`POST /mcp` (Streamable HTTP) exposes da_boss to other agents — an agent in one Claude session can spawn, steer, review, and deploy through it:

`create_agent`, `get_agent`, `list_agents`, `start_agent`, `pause_agent`, `resume_agent`, `kill_agent`, `send_input`, `get_agent_events`, `resize_agent`, `list_reviewable_changes`, `request_review`, `get_verdict`, `run_checks`, `sync_main`, `deploy_branch`, `get_deploy_policy`, `list_deploys`, `get_deploy_verdict`, `list_pipeline_runs`, `get_pipeline_run`, `attach_pipeline_runs`, `list_pending_permissions`, `resolve_permission`, `list_secrets`, `check_pipeline_secrets`, `set_secret`, `delete_secret`

Mint a scoped API token (`dbt_…`) in Settings; tokens are default-deny with scopes like `mcp`, `agent:create`, `review:create`, `review:read`.

**Secrets over MCP.** `list_secrets`, `check_pipeline_secrets`, `set_secret` and `delete_secret` manage the caller's own vault (the named secrets a phase's `requires:` asks for). They need their own scopes, `secrets:read` (names and the `requires:` check) and `secrets:write` (set and delete), which a new token doesn't get unless you tick them. No tool returns a value, and every set and delete is in the audit log (who, which name, where the value came from), never the value. To set a value without it passing through the calling agent's context, put it in a Kubernetes Secret in da_boss's namespace, label that Secret `daboss.io/secret-import=allow`, grant da_boss `get` on it, and call `set_secret` with `from_k8s_secret: {secret, key}`. da_boss's own app Secret is never importable. A run reads the vault of the user it runs as. A phase whose required secret is missing doesn't start: its launch fails with `Missing required secret '<name>'` before any run or pod is created.

## Configuration

All config is environment variables (see `.env.example`). The important ones:

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `postgres://daboss:daboss@localhost:5432/daboss` | Postgres connection (required) |
| `SESSION_SECRET` | dev value | Express session secret — set it |
| `DABOSS_CIPHER_KEY` | — | **Required.** Key for the AES-256-GCM credential vault |
| `PORT` | `3847` | Server HTTP port |
| `AGENT_EXECUTION` | `inprocess` | `pod` (Kubernetes, recommended) or `inprocess` (host, dev only) |
| `AGENT_SIDECAR` | `off` | `on` enables the native sidecar (heartbeat, telemetry, leases) |
| `WORKER_IMAGE` | `da-boss:local` | Image for agent pods (keep in sync with the deployed boss image) |
| `POD_NAMESPACE` | `daboss` | Namespace for agent/pipeline/build pods |
| `WORKSPACE_PVC_SIZE` | `20Gi` | Per-user workspace volume size |
| `MAX_CONCURRENT_AGENTS` | `3` | Dispatch-queue slot count |
| `AUTH_MODE` | `local` | `local` or `oidc` (see `OIDC_*` vars in `.env.example`) |
| `SUPERVISOR_INTERVAL_MINUTES` | `5` | Supervisor cron cadence |
| `SUPERVISOR_CREDENTIAL_USER` | — | Whose Claude credential powers headless supervisor/review calls (also settable in the admin UI) |
| `LEASE_MODE` | `advisory` | Freeze-leases: `advisory`, `enforce`, or `off` |
| `DABOSS_AUTO_TEST` | `false` | Auto-run test phases when an agent completes |
| `DABOSS_BUILD_SERVICE_ACCOUNT` | — | KSA for kaniko pushes (with `DABOSS_KANIKO_*` resource knobs) |
| `NTFY_TOPIC` | — | ntfy.sh topic for push notifications |
| `TRUST_PROXY` | — | Set behind a load balancer so rate limiting and audit IPs see the real client |
| `DABOSS_SIZE_PRESETS` | built-in s/m/l/xl | JSON override of pod size presets (also editable in the admin UI) |

## Architecture notes

- **Server** (`server/src/`): `agent/` (manager, pod dispatcher, image builders, sizing, tool policy), `pipeline/` (config, phase runner, review agents, deploy agents, main-watch, scheduler), `worker/` (pod-side agent loop), `sidecar/` (heartbeat + leases), `supervisor/` (checks, dispatch queue, reaper), `leasing/` (freeze-set computation), `forge/` (GitHub REST), `api/` (REST router, MCP, auth, tokens, WebSocket, PG live relay), `db/` (33 migrations, all SQL in `queries.ts`), `crypto/` (cipher seam — `local` AES-GCM today, KMS/Vault pluggable).
- **UI** (`ui/src/`): Dashboard, Agent detail (stream, plans, files, activity trace, size/merge/deploy controls), Reviews queue, Discover (import existing local Claude sessions), Settings (credentials, secrets, tokens, admin panels, pipeline builder).
- **Statuses** roll up agent + pipeline + review + deploy state into one canonical value: `pending → queued → running → … → testing → reviewing → ready → landing → merged → deploying → deployed/done`, with `waiting_*`, `fix`, `hold`, `paused`, `failed` along the way.
- **Design docs**: [`da_boss-distributed-plan.md`](da_boss-distributed-plan.md) is the architecture rationale (leases, intents, merge queue, neutrality seams); the phase-0 and review-platform plans are historical design records.

## Legacy single-machine mode

The original macOS launchd service (`npm run install-service`, `service:start|stop|logs`) still works and runs agents in-process on the host. It predates the Kubernetes architecture: no pods, no per-user isolation, and host-level `claude` process management that can interfere with other Claude sessions on the machine. Prefer the Kubernetes deployment for anything beyond a quick trial.

## License

MIT
