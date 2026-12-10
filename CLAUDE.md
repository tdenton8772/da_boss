# da_boss — Control Plane for Claude Code Agent Fleets

Multi-user platform that runs Claude Code agents in Kubernetes pods (one pod per agent, per-user credentials) and drives their work through a test → review → merge → deploy pipeline. Built on `@anthropic-ai/claude-agent-sdk`. Domain-neutral: target repos declare toolchain + pipeline in their own `.daboss/` directory.

**Public repo.** Everything committed must be publishable. Deployment specifics (`k8s/` manifests except the two tracked `.md` files, `cloudbuild.daboss.yaml`, `INFRA_HANDOFF.md`) are gitignored — they exist locally but must never be committed.

## Quick Start

```bash
npm run test         # 434 tests, 48 files (offline, pg-mem)
npm run build        # production build (server tsc + ui vite)
npm run dev          # local dev server (:3847) + vite UI (:3848) — needs PG port-forward (below)
```

Auth is per-user (register in the UI; first registered user becomes admin). `.env` needs `DATABASE_URL`, `SESSION_SECRET`, and `DABOSS_CIPHER_KEY` (see `.env.example`).

### Run in the local kind cluster (preferred — see "k8s-only" below)

```bash
# Postgres (once): applied to docker-desktop cluster, then port-forward for dev
kubectl --context docker-desktop apply -f k8s/postgres.yaml
kubectl --context docker-desktop -n daboss port-forward svc/postgres 5432:5432 &

# control plane: build image (docker-desktop kind shares the local image store), deploy, UI on :8080
docker build -t da-boss:<tag> .        # tag must match BOTH the Deployment image AND its WORKER_IMAGE env
kubectl --context docker-desktop apply -f k8s/daboss.yaml
kubectl --context docker-desktop -n daboss rollout restart deploy/daboss
kubectl --context docker-desktop -n daboss port-forward svc/daboss 8080:3847 &
```

**k8s-only:** don't run agent execution on the host — the in-process runner scans the host process table and can kill unrelated `claude` sessions. Inside a pod's PID namespace it can't. `AGENT_EXECUTION=pod` in cluster manifests.

**WORKER_IMAGE drift gotcha:** `kubectl set image` updates only the boss container — agent pods launch from the `WORKER_IMAGE` env var (deploy agents from `DABOSS_DEPLOY_AGENT_IMAGE`), which stay stale. Update all of them together (the manifests set them from one tag; ad-hoc image bumps don't).

### GKE builds (Cloud Build)

Images for GKE are built by Cloud Build (amd64), never local buildx, from the **gitignored** `cloudbuild.daboss.yaml` — usage, image list, and the BuildKit registry-cache setup are in `k8s/gke/RUNBOOK.md` §2. One `Dockerfile`, three published targets: `runtime` (default, last stage — boss/orchestrator/agent pods), `deploy-agent` (+ gcloud/kubectl), and `os` (OS-only base for repo toolchain images). Keep `runtime` the last stage so a plain `docker build` still picks it.

## Architecture

```
Browser (React :3848)  ──REST + WS──▶  Boss (Express :3847)  ──▶  Kubernetes API
MCP clients ──POST /mcp──▶                 │                       ├─ agent pods (worker + optional sidecar)
                                           │                       ├─ pipeline pods (runner + recorder)
                                      Postgres ◀─LISTEN/NOTIFY──── ├─ kaniko build pods
                                           │                       └─ cleanup pods
                              Supervisor (cron + dispatch queue; optional standalone orchestrator pod)
```

**Pod↔boss bus:** pods talk to the boss ONLY via Postgres — LISTEN/NOTIFY channels (`daboss_agent_event`, `daboss_permission`, `daboss_pipeline_done`, `daboss_agent_queued`, `daboss_agent_cmd`) plus row polling. No shared memory. `api/live-relay.ts` re-emits pod events onto the in-process bus. Every LISTEN goes through `db/listen.ts` (`listenWithReconnect`) — one client per attempt, retired before the single retry, so a flapping DB never leaves a stale listener double-handling NOTIFYs.

### Server (`server/src/`)

| Module | Purpose |
|---|---|
| `index.ts` | Entry — Express 5, session, WS, static UI, starts: live relay, pipeline listener, dispatch queue, pod reaper, heartbeat reaper, main-watch, phase scheduler |
| `config.ts` / `models.ts` | Env config; **model catalog + role defaults** — models/effort levels discovered from the bundled CLI (`supportedModels()` → aliases) merged with the Models API (`GET /v1/models` → pinned versions + effort capabilities), both on the supervisor credential, cached in app_settings, refreshed daily + on SDK bump); per-role `{model, effort}` (agent/template/review_agent/reviewer/supervisor/sizing/deploy) = built-in aliases < `DABOSS_MODEL_DEFAULTS` < admin UI. **Never hardcode a model id or effort** — call `resolveRole()` |
| `agent/manager.ts` | Create/start/pause/resume/kill/input, branch naming, input queues, restore on restart, `offboardUser` |
| `agent/pod-dispatcher.ts` | Pod-per-agent: pod build, ephemeral cred Secret, per-user RWO workspace PVC, reaper, failure reasons, lost-volume recovery, pipeline/cleanup pod launch |
| `agent/runner.ts` | Legacy in-process runner (dev only) — wraps SDK `query()`, host PID tracking |
| `agent/image-builder.ts` | Kaniko in-cluster builds for pipeline `build:` images; single-flight, adopts in-flight pods |
| `agent/agent-image.ts` | Self-provisioning agent images from repo `.daboss/agent.Dockerfile`; content-addressed tags; `daboss-hash-include`; toolchain flavors = build targets |
| `agent/image-prewarm.ts` | Pre-builds active repos' toolchain images on boss startup (deploys) and when main-watch sees a repo's main move — the first agent after a change doesn't wait on the build |
| `agent/sizing.ts` | T-shirt pod sizes s/m/l/xl; presets overridable via env + admin UI |
| `agent/tool-policy.ts` | Shared safe/escalate tool policy (`auto`/`ask`/`strict`) — single source of truth for boss handler AND pod worker |
| `agent/permissions.ts` | In-process `canUseTool` + permission resolution |
| `agent/templates.ts` | Built-in templates (PR Adopter, Code Reviewer, …) |
| `pipeline/config.ts` | Parses `.daboss/pipeline.yaml` (phases: command/image/build/requires/params/gate/only_ref/adapter/lease/services/service_account/agent/schedule/artifact_from/expose_to_agents/timeout_minutes/after/on_push/needs) |
| `pipeline/approval.ts` | **Per-repo deploy approval** (admin-set in da_boss, never in the repo; default `required`): at `required` every phase but tests needs a person whatever its `gate:`, no `on_push`, no token deploys. Enforced at one point: `resolvePhase` adds the gate, `launchResolved` refuses a held phase without `approvedBy` (only the approve click, a person's branch deploy, or an `after:` phase riding on an approved run pass one). Token `deploy_repos` allow-list |
| `pipeline/service.ts` | Phase resolution + launch; test phases; deploy-gate tests; artifact seeding (`$DABOSS_SEED`, ≤900KB) |
| `pipeline/runner.ts` / `recorder.ts` | Pipeline pod entrypoint; recorder sidecar writes `/work/.daboss/{exit,log,artifact}` |
| `pipeline/completion.ts` | `LISTEN daboss_pipeline_done` → PR comment, ready-on-green, land-on-pass merge, propose deploy |
| `pipeline/review-agent.ts` / `review-logic.ts` / `review.ts` | Review AGENT dispatch (`review_agent` role — inherits the reviewed agent's model by default), verdict extraction (`reviewer` role) → `merge|fix|hold`; fork PRs via `refs/pull/N/head` (untrusted) |
| `pipeline/deploy-agent.ts` | Deploy agent dispatch, branch→staging deploys, deploy-run reconciliation |
| `pipeline/main-watch.ts` | Polls active repos' main HEAD; re-runs test phases when it moves (manual merges bypass da_boss), plus `on_push` phases where the repo's deploy approval allows (each waits for its `needs` on the same commit, one at a time per repo, skipped once main moves on). One sweep per repo at a time; a phase is recorded in flight before its launch, and a head's images are built once before its first pod. Each run's final status is posted as it finishes; a finished main run nudges a sweep (`nudgeMainWatch`) |
| `pipeline/scheduler.ts` | `schedule: nightly` phase sweeps |
| `dev/config.ts` / `manifest.ts` / `dev-env.ts` / `handback.ts` | **Dev environments**: parse a repo's `.daboss/dev.yaml`; build the dev Deployment + in-pod scripts (clone/setup/start/sync — git token on stdin only) + the human's port-forward/copy commands + a local-Claude prompt; lifecycle (start → provision in background, sync, extend, stop, expiry reaper); hand-back = ensure PR + run gates + queue review |
| `worker/index.ts` | Pod-side agent loop: clone, SDK loop, DB-mediated permissions, steer listener, uploads → `/work/.daboss/uploads`, plan capture from `~/.claude/plans`, auto-commit + push + draft PR per turn, `WORKER_SCRIPT` scripted mode |
| `worker/project-context.ts` / `repo-mcp.ts` | Inject repo CLAUDE.md; load repo `.mcp.json` (skipped for reviewers/untrusted) |
| `worker/cleanup.ts` | State-cleanup pod — prunes deleted agents' transcripts from the user's workspace shard |
| `sidecar/index.ts` | Native sidecar: heartbeat, git telemetry, command channel, freeze-lease cycle + evasion strikes |
| `leasing/freeze-set.ts` | Semantic blast radius: git diff + universal-ctags + git grep (edited fns + 1-hop callers) |
| `orchestrator/index.ts` | Standalone supervisor pod entrypoint |
| `supervisor/checks.ts` | Stuck/stale/budget checks, lease reclamation + overlap alerts, Claude eval of idle/completed agents (steer/block/notify), queue test cycles |
| `supervisor/dispatcher.ts` | The dispatch queue: `LISTEN daboss_agent_queued` + fallback sweep, slot-limited, auto-sizes unsized agents via one Claude call. Dispatches run **concurrently** (in-flight map counts against the cap) — one agent waiting on an image build never blocks the rest |
| `supervisor/reaper.ts` | Heartbeat reaper (pod mode) — dead pods → paused, unsticks reviews |
| `supervisor/credential.ts` | Headless Claude calls borrow a designated admin's vault credential; degrades to rules-only |
| `forge/github.ts` / `sync-branch.ts` / `adopt.ts` | GitHub REST (PRs, branches, merges, comments, diffs); merge base→head else hand conflict to the agent; resolve a branch/PR#/PR URL to adopt (shared by UI + MCP) |
| `api/router.ts` | Main REST router (~1650 lines) — agents, reviews, merge (land gate), deploys, pipeline, files, admin, budget |
| `api/mcp.ts` | MCP Streamable-HTTP server at `POST /mcp` — 37 tools (create/control agents — `create_agent` can `adopt` an existing branch/PR, and `attach_runs` / `attach_pipeline_runs` hand an agent pipeline run logs as files in `/work/.daboss/uploads` since its pod can't reach the API; `adopt_change` hands a finished branch to gates + review with no agent run — `list_models`, dev envs: `start_dev_env`/`get_dev_env`/`sync_dev_env`/`stop_dev_env`/`handback_change`, uploads: `list_agent_files`/`read_agent_file`, reviews, deploys (`deploy_branch` refused for a token on a repo at `required` or outside the token's `deploy_repos`; `get_deploy_policy` reads the setting), checks, pipeline runs: `list_pipeline_runs`/`get_pipeline_run` read any run and its log, incl. main-watch runs that belong to no agent, secrets vault: `list_secrets`/`check_pipeline_secrets`/`set_secret`/`delete_secret` — names only, never values; own scopes `secrets:read`/`secrets:write`; `from_k8s_secret` imports a key of a Secret labelled `daboss.io/secret-import=allow`) |
| `api/auth.ts` / `tokens.ts` | Local (scrypt, first user = admin) + provider-neutral OIDC; `dbt_` API tokens, scoped, default-deny |
| `api/live-relay.ts` / `websocket.ts` | PG LISTEN → in-process bus → WS broadcast |
| `api/agent-status.ts` | Canonical rolled-up `status` (testing/reviewing/ready/landing/merged/deploying/deployed/…) — server-computed wins in UI |
| `api/discovery.ts` / `usage.ts` | Import host `~/.claude` sessions; Claude account usage widget |
| `db/` | pg pool; **39 migrations** (`migrations.ts`); ALL SQL in `queries.ts` (async, `$N` params, no raw SQL elsewhere) |
| `secrets/vault.ts` | Vault write path + `requires:` check shared by REST and MCP: set/delete audited (name + source, never the value) |
| `crypto/cipher.ts` | `SecretCipher` seam — `local` AES-256-GCM today; KMS/Vault are config seams, no provider hardcoding |
| `tokens/budget.ts` | Daily/monthly budgets, priority-tier pause |
| `testing/` | Live-agent scenarios, scripted land-conflict fixture, hidden `usr_test_harness` user |
| `utils/claude-lock.ts` | `withClaudeLock` — see "Serialized Claude calls" below |

### UI (`ui/src/`)

Pages: `Dashboard` (agent grid, search/filter/sort, budget, usage), `AgentDetail` (stream, plans, uploaded files, activity trace, pod size, merge-main, deploy-branch, verdict card with override guard), `Reviews` (shared queue: deploys awaiting approval + changes awaiting merge, per repo), `Discover` (import host sessions), `Settings` (credentials, git token, secrets vault, API tokens, admin: users/supervisor-credential/size-presets/default-repo/scenarios, pipeline builder), `Login` (local or SSO).

Notable components: `PermissionDialog` (per-tool approval incl. AskUserQuestion + ExitPlanMode plan review), `AgentActivity` (linked runs + child agents with inline logs), `PipelineBuilder` (authors `.daboss/pipeline.yaml`, live-validated against the server parser), `CreateAgentForm` (templates, PR/branch adoption, model + effort pickers fed by `GET /api/models`), `ModelDefaultsPanel` (admin: per-role model + effort, catalog refresh). `agentStatus.ts` derives one status everywhere; server-computed `status` wins.

### Database (Postgres, 39 migrations, 25 tables)

`agents`, `agent_events`, `agent_commands`, `agent_files`, `token_usage`, `permission_requests`, `budget_config`, `supervisor_runs`, `audit_log`, `fleet_nodes`, `users`, `user_credentials`, `user_git_credentials`, `user_secrets`, `offboarded_identities`, `app_settings`, `dev_envs`, `leases`, `intents`, `dev_delta_materialization`, `pipeline_runs`, `reviews`, `api_tokens`, `repo_policies`, `schema_version`.

### Agent state machine + status

Raw states: `PENDING → QUEUED → RUNNING → COMPLETED/FAILED`, `WAITING_PERMISSION/WAITING_INPUT`, `PAUSED`, `ABORTED`; retry/resume re-enter RUNNING. `api/agent-status.ts` rolls agent + pipeline + review + deploy state into the canonical UI status (`testing`, `reviewing`, `ready`, `fix`, `hold`, `landing`, `merged`, `deploy_gate`, `deploying`, `deployed`, `done`, …).

### Change lifecycle

Agent branch → auto-commit + draft PR each turn → test phases (`test`/`test-*` in pipeline.yaml; on-demand, or on-completion with `DABOSS_AUTO_TEST`) → review agent verdict `merge|fix|hold` → **land gate** (`POST /api/agents/:id/merge`): rebase on main → retest → merge on green; 409 on conflict (agent resolves), hold/fix need `override:true` → deploy phase on main (`gate: human`, `agent: true` = managed deploy agent) with outcome fed back to the origin change. Branch deploys to staging bypass the main-only gate.

## Per-repo contract (`.daboss/` in the TARGET repo)

- `.daboss/agent.Dockerfile` — `FROM ${DABOSS_BASE}` + toolchain; kaniko-built once, content-addressed (base + Dockerfile + `# daboss-hash-include: <paths>`); build targets = per-agent toolchain flavors; falls back to base image on failure. **Split layout** (`DABOSS_AGENT_BASE_IMAGE` set — GKE): `DABOSS_BASE` is the OS-only `da-boss-os` (node/git/ctags, **no `/app`** — don't use da_boss code at build time), keyed by its layer digests so da_boss deploys reuse the image; the pod mounts `WORKER_IMAGE`'s `/app` read-only as a k8s image volume. Unset (local kind): `DABOSS_BASE` = the full worker image, rebuilt per deploy.
- `.daboss/dev.yaml` — optional **dev environment** (see `dev/config.ts`): namespace, port, image (`agent` = the toolchain image), service account, sidecars, env / secret_env / env_from (`${user.email}`, `${branch}` templating), `setup`/`start`/`sync` commands, `ready_check`, `ttl_hours`, `sync_exclude`. Read from the default branch only (it names namespaces/SAs/secrets — a branch can't change what da_boss applies). The namespace must be in `DABOSS_DEV_NAMESPACES` and da_boss needs RBAC there (`k8s/gke/RUNBOOK.md`).
- `.daboss/pipeline.yaml` — phases (see `pipeline/config.ts`). Runner contract: env in, exit code = verdict, stdout streamed, `$DABOSS_ARTIFACT` = review artifact.
- Runtime scratch `/work/.daboss/{log,exit,artifact}` and attached files (`/work/.daboss/uploads/`) are git-excluded by the worker (`.git/info/exclude`), so no auto-commit takes them.

## Key SDK Integration Points

- `query({ prompt, options })` → `AsyncGenerator<SDKMessage>` — iterated in `worker/index.ts` (pods) and `agent/runner.ts` (legacy)
- `options.resume` (session id), `options.canUseTool` (permission control point), `options.includePartialMessages` (live streaming), `options.abortController`, `options.maxTurns` / `maxBudgetUsd`, `options.model` / `options.effort` (via `sdkModelOptions()`)
- `Query.supportedModels()` — the CLI's model catalog (aliases + `resolvedModel` + `supportedEffortLevels`); answered at session init, so the catalog fetch sends no prompt and costs no tokens
- **Repo-config trust boundary** (`worker/isolation.ts`): `strictMcpConfig: true` for every agent — CLI 2.1 otherwise auto-starts every server in a repo's `.mcp.json` — and the worker passes the repo's servers itself (non-review agents only). `settingSources: ["project"]` (repo hooks + permissions) for a repo's own agents, `[]` for review agents so a fork PR's hooks never run. Reviewers still get CLAUDE.md (the worker injects it).
- Plan capture: `ExitPlanMode` input is `{}`; the real plan is the file the agent Writes to `~/.claude/plans/` — worker instructs agents accordingly and captures it

## Development Patterns

- **Node 22** (`.nvmrc`), npm workspaces (`server/`, `ui/`), ESM throughout (`.js` import extensions)
- TypeScript: server builds from `tsconfig.base.json` (**not** strict); UI has its own strict config
- Express 5 (`/{*splat}` wildcards), React 19, react-router 7, Tailwind v4 (CSS-first, dark theme), Vite proxies `/api` + `/ws` in dev
- **Postgres only** — `DATABASE_URL`; locally PG runs in the docker-desktop cluster with a port-forward. Tests use **pg-mem** via `resetDb()`, fully offline
- **Serialized Claude calls:** boss-side reviewer/supervisor/sizing Claude calls MUST use `withClaudeLock` + per-call `options.env` — concurrent claude CLIs share `~/.claude` → empty results + OOM
- All SQL lives in `db/queries.ts`, parameterized. UI base path from `import.meta.env.BASE_URL` (`VITE_BASE` build arg — `/` locally, sub-path behind a reverse proxy)
- Live testing without tokens: `scripts/scenario-collision.sh` (scripted workers + sidecars in kind); admin Scenario panel runs real-agent narrative scenarios

## Environment Variables

See `.env.example` for the documented set. Core: `DATABASE_URL`, `SESSION_SECRET`, `DABOSS_CIPHER_KEY` (required — credential vault key), `PORT` (3847), `AUTH_MODE` (`local`|`oidc` + `OIDC_*` block), `CRYPTO_PROVIDER` (`local`).

Cluster: `AGENT_EXECUTION` (`inprocess`|`pod`), `AGENT_SIDECAR` (`on`|`off`), `WORKER_IMAGE`, `DABOSS_AGENT_BASE_IMAGE` (split agent-image layout), `DABOSS_DEV_NAMESPACES` (dev envs allowed here; empty = off), `DABOSS_DEV_KUBE_CONTEXT` (kubectl context named in the human's port-forward command), `DABOSS_DEV_KUBE_SETUP` (one-time command that creates it, shown as step 0), `POD_NAMESPACE` (`daboss`), `APP_SECRET_NAME`, `WORKSPACE_PVC_SIZE` (20Gi), `TRUST_PROXY`.

Behavior: `MAX_CONCURRENT_AGENTS` (3), `SUPERVISOR_INTERVAL_MINUTES` (5), `SUPERVISOR_CREDENTIAL_USER`, `PERMISSION_TIMEOUT_MINUTES` (30), `STUCK_THRESHOLD_MINUTES` (15), `DABOSS_AUTO_TEST` (false), `LEASE_MODE` (`advisory`|`enforce`|`off`), `DABOSS_MAIN_WATCH_INTERVAL_SECONDS` (600), `DABOSS_MAIN_WATCH_SETTLE_SECONDS` (0: coalesce pushes; a head is tested once it stays put this long, never while the previous head is still testing), `DABOSS_MAIN_WATCH_MAX_PARALLEL` (0 = all phases at once; else the rest queue), `DABOSS_MAIN_WATCH_REPOS` (comma list; empty = every agent/pipeline repo), `DABOSS_MAIN_WATCH_QUOTA_WAIT_MINUTES` (30: a launch the namespace quota refuses leaves its phase queued and is tried again each sweep; after this long it is the phase's error; 0 = at once), `DABOSS_COMMIT_STATUS` (off; on = a `daboss/<phase>` GitHub status per phase, token needs status write), `DABOSS_COMMIT_STATUS_RETRY_SECONDS` (`3,10,30`: waits before further tries of a status post that got a 5xx or no answer; a final status still not taken keeps the head `concluding` and is posted again each sweep), `DABOSS_PUBLIC_URL` (status link), `DABOSS_SCHEDULE_SWEEP_INTERVAL_SECONDS` (300), `PIPELINE_TIMEOUT_MINUTES` (60: how long a phase in its own image may run, unless it sets `timeout_minutes`), `DABOSS_REAPER_*`, `SIDECAR_*`.

Pods: `DABOSS_POD_NODE_SELECTOR` / `DABOSS_POD_TOLERATIONS` (JSON; placement of agent, pipeline, build and cleanup pods), `DABOSS_PIPELINE_POD_GRACE_SECONDS` (300: a finished pipeline pod is kept this long so its log can still be read; its run is recorded and its credential secret deleted at once; 0 = delete at first sight), `DABOSS_REGISTRY_SECRET` (dockerconfigjson Secret: imagePullSecrets, kaniko push, registry check auth) — all in `agent/pod-spec.ts`. Pods get **no service-account token** (`automountServiceAccountToken: false`) unless they run as a named SA that needs the API (phase/agent `service_account`, the cleanup pod); image builds never get one.

Builds/sizing: `DABOSS_BUILD_SERVICE_ACCOUNT`, `DABOSS_KANIKO_IMAGE` (default: last upstream release, pinned by digest)/`_MEMORY`/`_CPU`, `DABOSS_BUILD_TIMEOUT_MS`, `DABOSS_SIZE_PRESETS`, `DABOSS_MODEL_DEFAULTS` (JSON `{role: {model, effort}}`), `DABOSS_DEPLOY_AGENT_IMAGE`. Misc: `NTFY_TOPIC`, `ANTHROPIC_ADMIN_API_KEY`, `CLAUDE_PATH`, `DABOSS_PR_DRAFT` (worker, default true).

## Working Conventions

- **App-code review gate only:** the review/test/merge gate covers app code. Agents may author infra PRs, but infra changes are reviewed/merged manually on GitHub — don't wire them into the gate.
- **Route work through da_boss when asked to:** if the workflow is "through daboss", dispatch agents/pipelines rather than doing it by hand, and never write synthetic ledger rows to reconcile out-of-band actions.
- **Never delete shared-repo refs without explicit per-instance approval.**
- Deployment docs that ARE tracked: `k8s/gke/RUNBOOK.md` (sanitized GKE runbook, placeholders only) and `k8s/gke/deploy-manager-prompt.md`. Keep them placeholder-only.

## Known Issues / Current State

- Legacy host mode (`AGENT_EXECUTION=inprocess`, launchd scripts) still exists for dev/trial but is deliberately not the supported path
- `.env.example` lags the full config surface (cluster/build/sizing vars are code-documented only, in `config.ts`)
- Design docs: `da_boss-distributed-plan.md` = still-authoritative architecture rationale; `da_boss-phase0-scope.md` and `da_boss-review-platform-plan.md` = historical records of completed phases
- Committed vendored SDK tarball at repo root (`anthropic-ai-claude-agent-sdk-0.2.85.tgz`)
