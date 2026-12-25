# Agnos — Current Stage Report

**Snapshot date:** 2026-12-25
**Repository:** Agnos
**Target architecture:** [`architecture.md`](../architecture.md)
**Classification:** Phase 1 foundation in progress; tenant-bound API principals, persisted tenant registry/principal lookup, role-based write authorization, per-tenant API stores, repository-mapped multi-tenant GitHub webhook routing with immutable numeric installation bindings, webhook secret rotation, lifecycle-triggered token-cache invalidation and active-run cancellation, optional shared Valkey rate limits with fail-closed behavior, and Compose runner hardening added; durable tenant lifecycle, tenant-separated webhook secrets/App credentials, durable installation lifecycle, distributed active-run coordination, and external staging remain; local-first; not production-ready
**Evidence basis:** source inspection, automated tests, executed PostgreSQL 17.11 integration runs on disposable local clusters on 2026-11-02 and 2026-11-03, an executed live `pg_dump` backup and `pg_restore` drill, worker admission-gate unit tests, Chromium tests for parallel admission and same-run duplicate serialization, artifact size pruning, and age-retention timing, durable-mode completion-metric and queued-cancellation checks against a live local API, capacity-deferral unit, PostgreSQL integration, and live API drill assertions on 2026-11-04, native Playwright end-to-end runs, frontend browser checks, a combined PostgreSQL-plus-Chromium test run on 2026-11-04, four-mode test matrices on 2026-11-05, 2026-11-06, and 2026-11-08 (137 tests), live Temporal adapter tests against a local headless dev server on 2026-11-06 and 2026-11-08 (5 tests, including a mid-execution cancellation), four API-plus-PostgreSQL end-to-end tests repeated three times on 2026-11-06, a Playwright check of the console audit and dead-letter panels against a synthetic API on 2026-11-05, a live full-stack Temporal drill on 2026-11-06 (API, fixture, Chromium worker, non-superuser PostgreSQL role, and a local headless Temporal dev server), standalone boot of the Temporal auto-setup image against a disposable PostgreSQL container on 2026-11-06, Docker Compose config validation for the default and `temporal` profiles, a local Compose boot plus end-to-end run on 2026-11-04, and on 2026-11-08 a full `temporal` Compose profile boot (API, worker, fixture, PostgreSQL, Temporal auto-setup, Temporal UI) with a passing run through Temporal, a verified workflow record, and a 200 artifact download. The 2026-11-08 work also fixed the API image base from Alpine/musl to Debian/glibc so Temporal's native core bridge can load, classified worker HTTP `429` as deferrable capacity instead of a consumed retry, and added automated coverage for both plus a mid-execution Temporal cancellation. A further 2026-11-08 pass added deterministic page-error, console-error, and same-origin request-failure evidence with text redaction in the worker, an authenticated Compose API healthcheck, a scheduled `backup` profile service with dump verification, an advisory Trivy image-scan CI job, and `npm run ci:local`. The repository now has a private GitHub remote (`tarunteju2/agn-1`) with workflow execution on GitHub Actions: run `42519700839` at commit `40526c2` completed all seven jobs successfully (unit, postgres, browser, compose-config, temporal, docker-build, image-scan). The first remote run (`42519081881`) failed only the browser job because `ubuntu-latest` had migrated to Ubuntu 26.04, which Playwright 1.56.1 does not support; all jobs are now pinned to `ubuntu-24.04`. The graphify knowledge graph predates this revision.

> This document describes what exists, what was actually exercised, and what remains. It deliberately separates **verified**, **inspected**, and **planned** behavior. No production telemetry, cloud deployment, live GitHub App, Kubernetes cluster, or externally deployed multi-tenant environment was available; API isolation has focused mock-store coverage, and the PostgreSQL multi-tenant API integration test passed in PR #7's PostgreSQL CI job.

---

## 1. Executive summary

Agnos is a runnable foundation for an autonomous AI QA platform, not the platform itself. The current implementation exercises one complete vertical slice:

1. A loopback API accepts a fixed `smoke` run or a signed GitHub `pull_request` webhook.
2. A run is persisted to JSONL or PostgreSQL.
3. A separate Playwright worker reuses one Chromium process with an isolated context per run against one operator-configured local target, blocks off-origin requests, and executes a deterministic title check.
4. The worker clears the run's artifact directory, then writes a trace, an optional failure screenshot, and a result document. Clearing means a retry that reuses the run ID cannot report evidence left by an earlier attempt. It admits up to `WORKER_MAX_CONCURRENCY` concurrent runs, queues a bounded number, rejects excess requests with `429`, and reports capacity on an authenticated `/health`. Duplicate requests for the same run ID serialize on an in-process per-run lock, so a duplicate waits instead of writing the same artifact directory concurrently.
5. The API exposes authenticated run state and artifact downloads. In PostgreSQL mode it can dispatch up to `RUN_CONCURRENCY` runs in flight and rotate them across a comma-separated `WORKER_URLS` fleet.
6. If a GitHub App is configured, the API posts a pending commit status when a PR run is accepted and a final status when it completes.
7. The API also serves a dependency-free landing page, API-token login page, and authenticated console from `public/`, with strict CSP and sessionStorage-only token handling. The console launches the fixed suite, follows dispatch, cancels active runs, lists history, downloads artifacts, shows the newest tenant audit events, and lists dead-lettered GitHub status reports with an operator retry action; it is not a multi-tenant dashboard.

The slice is real and was observed end to end on this machine. It is still far from the five-plane target architecture. Durable orchestration is now partially implemented for PostgreSQL: the API claims leased runs atomically, persists attempts, retries transient worker failures with exponential backoff, heartbeats running leases, and recovers expired leases after a crash. Dispatch can keep up to `RUN_CONCURRENCY` runs in flight per API process and routes them across a `WORKER_URLS` fleet using periodic authenticated health probes, least-loaded selection, and local in-flight reservations; the worker independently bounds its concurrent runs and waiting queue. Cancellation is durable for queued runs and cooperative for running runs; the API aborts its active worker request, the worker closes the run's browser context on disconnect, and an owning API process aborts its local request when a tenant-scoped PostgreSQL notification reports another process's cancellation. The heartbeat remains the fallback if the listener is unavailable. Completion is forced to `canceled` when a request races the worker result. Completion and requeue are fenced by worker ID, attempt number, and a live lease, and heartbeat is fenced by worker ID and attempt number, so a worker that lost its lease cannot overwrite or extend a later attempt. Completion also records the accepted attempt, making a retry of the same claim return the existing terminal row; the dispatcher reads that row back when an acknowledgement is lost and still publishes the GitHub status. Durable-mode run listing, single-run reads, cancellation lookup, artifact lookup, and webhook delivery replay now query PostgreSQL, so separate API processes see shared run state and return the winning run after a delivery insert race. Terminal runs produced by lease recovery now notify the completion hook, so a recovered GitHub run can still publish a final status. The PostgreSQL dispatcher remains the default. An optional Temporal adapter exists behind `RUN_ORCHESTRATOR=temporal`: one workflow per run, workflow ID equal to the run ID, task queue `agnos-runs`, PostgreSQL as the source of truth, and no dispatcher in that mode. A start failure marks the run failed and returns `503`; queued runs at boot receive idempotent starts; a periodic expired-lease recovery loop (`TEMPORAL_RECOVERY_MS`, default 30000) requeues or starts recovered runs; cancellation stays PostgreSQL-authoritative plus a best-effort Temporal cancel. Temporal cancellation remains cooperative; the recovery loop and mid-execution cancellation are now automated, the full `temporal` Compose profile booted end-to-end on 2026-11-08, and no live GitHub App was exercised. A worker HTTP `429` is classified as deferrable capacity, so it no longer consumes an attempt in PostgreSQL mode. At boot and every `ARTIFACT_RECONCILE_MS` (default 300000) the API reconciles on-disk artifacts for terminal runs whose persisted artifact list is empty (add-only, local filesystem only, skipping symlinked run directories), so evidence survives a lost completion response. Terminal GitHub statuses are republished at boot and on a `GITHUB_RECONCILE_MS` interval with bounded per-run attempts. Cross-process cancellation uses a best-effort notification push with heartbeat fallback. JSONL mode still uses the serialized in-process queue with interrupted-run semantics. PostgreSQL now has versioned migrations, a non-owner `agnos_app` role with `NOSUPERUSER`, `NOBYPASSRLS`, no memberships, and DML-only grants, and configurable connection/statement/idle timeouts. A durable `audit_events` table records run creation, cancellation outcomes, artifact downloads, and status-report retries under forced RLS; the app role can only insert and select audit rows. Artifact downloads fail closed when that audit insert fails, returning `503` before any bytes are served; run creation now also fails closed for both the API and webhook path (`503` before create), with the documented trade-off that an accepted audit row can precede a failed persist. Cancellation and status-report retry audits remain best effort. API startup rejects a superuser, `BYPASSRLS`, table-owner, or privileged-member database role and verifies row-level security metadata (`relrowsecurity`, `relforcerowsecurity`, and the tenant policy) on both `runs` and `audit_events`; an integration test connects as a temporary non-superuser role and checks isolation. The PostgreSQL assertions were executed on 2026-11-02 and re-executed on 2026-11-03 against disposable PostgreSQL 17.11 clusters: all three integration tests passed, including non-superuser RLS and cancellation delivery. Durable dispatcher terminal completions and queued cancellations now also flow through the API completion hook, so process-local completion and duration metrics are counted in PostgreSQL mode. That run exposed and fixed a `jsonb` cast bug in terminal completion; the restore drill separately exposed and fixed a missing `pg_restore --dbname` argument. The CI workflow defines unit, PostgreSQL service, browser, Compose-config (default, `temporal`, `backup`), default-stack Compose runtime smoke, live Temporal, image-build, and advisory image-scan jobs; remote run `45937400583` completed all eight jobs successfully on 2026-11-27 after the Compose migration-image and image-scan disk-space fixes, and runs `51708492144` (PR) and `51708482412` (push) passed all eight jobs on 2026-12-25, including the Chromium browser and Compose runtime-smoke jobs after adding `cap_add: [SYS_CHROOT]` to the worker and clearing Ubuntu 24.04's userns restriction for Chromium's sandbox. The API now exposes authenticated `/health` with a store ping and process-local Prometheus `/metrics`. API and worker logs are single-line JSON with redacted secrets and one access record per API request carrying `requestId`, method, path, status, and duration. API bearer principals are tenant-bound and carry one of three roles (`read-only`, `operator`, `admin`); the API enforces write access at the HTTP boundary. `API_TOKENS` replaces the legacy single-token principal when configured and may map principals to different tenants. The API creates tenant-bound stores per configured tenant and routes reads, writes, audits, queue metrics, restores, artifact reconciliation, and cancellation through the authenticated tenant's store. PostgreSQL isolation uses a separate tenant-bound store context per tenant; JSONL uses `STATE_FILE` for the configured `TENANT_ID` and `STATE_FILE.<tenantId>` for other tenants. `GITHUB_TENANTS` optionally maps repositories to tenants: a pull request whose repository matches an entry is created in that entry's tenant store, its installation ID must match the entry's installation ID when set, otherwise the global `GITHUB_INSTALLATION_ID` when one is configured (while neither is configured, no installation is enforced, matching legacy unconfigured behavior); unmapped repositories fall back to the default `TENANT_ID`, and delivery deduplication stays tenant-scoped, so one replayed delivery can still create runs for different tenants. Mapped runs publish pending and final GitHub statuses through the same cached-per-installation reporter with their own tenant store marks; every tenant still shares one webhook secret and one GitHub App credential set, tenant membership remains static configuration, and Temporal still supports one tenant per API process. Signed-webhook unit tests cover repository routing, per-route and global installation enforcement, default-tenant fallback, cross-tenant delivery handling, and rejection of routes without a configured tenant store, alongside the mock-store API isolation tests and the PostgreSQL multi-tenant integration test; the PostgreSQL test passed in the PR #7 CI job.

**Stage verdict:** Phase 0 is complete within reference scope (single tenant, one webhook path, API + Temporal + PostgreSQL, fixed target, isolated worker, deterministic smoke test, artifacts, PR status via a mock GitHub API, scheduled local backups, and remote CI green on every job). Phase 1 has started with tenant-bound API principals and persisted principal lookup, role-based write authorization, per-request tenant routing through separate stores, webhook installation binding and lifecycle cancellation, optional shared rate limiting, and Compose runner hardening. Durable tenant membership lifecycle, tenant-separated GitHub App credentials and webhook secrets, durable installation lifecycle state, distributed active-run coordination, multi-tenant Temporal orchestration, finer-grained administration, and BYOK are not implemented. The only remaining Phase 0 validation is a live GitHub App installation, which needs operator credentials and a public webhook ingress. Phases 2–5 have not started.

### Historical Phase 1 workstream update — 2026-12-24 (superseded by 2026-12-25 update)

Evidence from local worktree and executed checks; this is not staging evidence:

- **1A — Tenant registry/RLS:** migrations `010-tenants.sql` and `011-api-principal-lookups.sql`, registry module, and pre-auth lookup function exist. PostgreSQL adversarial tenant probes and lookup tests passed locally. Lookup is not wired into the server authentication path. Runtime role is `agnos_app`; production migration ownership by `agn_migrator` remains unverified.
- **1B — GitHub isolation:** local in-memory helpers cover immutable-ID binding resolution, token-cache mechanics, and HMAC helper cases. They are not wired into the live webhook path; current routing and secret handling retain prior behavior. Lifecycle events do not invalidate cached tokens, and no durable lifecycle state or live GitHub App ingress was verified.
- **1C — Shared admission/scheduling:** `src/rate-limiter.js` and a Temporal fairness proposal are present. The lane reports typecheck passed and focused limiter tests passed 5/5 using shared in-memory fake state; no Valkey dependency, live Valkey server, or real multi-replica run was verified. The API continues to use process-local limits, and adapter integration remains incomplete.
- **1D — Runner/artifacts:** browser launch helper enforces Chromium sandbox setting and a seccomp profile is present. The profile is not attached by current Compose; target-stack egress denial and sandbox behavior are not validated.
- **1E — Staging prep:** proposal-only Compose skeleton, CI gap analysis, and six-gate checklist exist. No external staging deployment or two-tenant exit-gate run has occurred.
- **Local verification:** with `TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/agn_test`, `npm test` completed with 226 tests, 214 passed, 0 failed, 12 skipped. `npm run typecheck` passed. Skips are optional Temporal/worker-browser suites; no result here proves the external staging gates.

Do not interpret the local workstream artifacts as production readiness or as completion of the Phase 1 exit gate.

### Phase 1 integration update — 2026-12-25

Local worktree evidence only; this is not staging evidence.

- **1A — Tenant registry/RLS:** Persisted principal lookup now resolves pre-auth principals in the API authentication path, and the runtime tenant registry seeds configured tenants into stores. Migration/lookup/RLS tests passed locally. Production migration ownership by `agn_migrator` remains unverified.
- **1B — GitHub isolation:** Webhook ingress now resolves immutable numeric `(installation_id, repository_id)` bindings when a registry is configured, accepts `GITHUB_WEBHOOK_SECRET_PREVIOUS` during rotation, invalidates cached tokens on installation/repository lifecycle events, and cancels matching active runs when an installation is suspended/removed or a repository is removed. Bindings and lifecycle state remain in-memory; live GitHub App ingress is not proven.
- **1C — Shared admission/scheduling:** `redis@6.4.0` is pinned, `src/valkey-rate-limiter.js` creates the shared client, and the async limiter supports sliding-window/token-bucket modes with process-local fixed-window fallback. `VALKEY_URL` enables shared limits at API/webhook/auth/run-create call sites with per-tenant and per-installation keys and fail-closed startup/503 behavior; no live Valkey server or real multi-replica cutoff run was verified. Active-run concurrency remains process-local, and the Temporal fairness proposal remains unimplemented.
- **1D — Runner/artifacts:** Compose sets the worker to `pwuser`, `AGN_CHROMIUM_SANDBOX: "true"`, `shm_size: 2gb`, and attaches `infra/security/playwright-seccomp.json`. The profile permits `chroot` only with `CAP_SYS_CHROOT`, so Compose adds `cap_add: [SYS_CHROOT]`; with that grant the sandboxed worker completed a smoke run locally and in CI `compose-runtime-smoke` on 2026-12-25. Target-stack egress denial is not verified; the Playwright image remains mutable and below roadmap target.
- **1E — Staging prep:** proposal-only Compose skeleton, CI gap analysis, and six-gate checklist remain. No external staging deployment or two-tenant exit-gate run has occurred.
- **Local verification:** with disposable local PostgreSQL, `npm test` completed 247 tests: 235 passed, 0 failed, 12 skipped. Default `npm test` without external services: 247 tests, 211 passed, 0 failed, 36 skipped. `npm run typecheck` passed. Skips are optional Temporal/worker-browser suites; no result here proves the external staging gates.

The Phase 1 exit gate remains open.

---

## 2. How this report was produced

### 2.1 Inputs inspected

| Area | Sources |
|---|---|
| Product/architecture intent | `architecture.md`, `README.md`, `docs/` (this document) |
| Runtime | `src/server.js`, `src/worker.js`, `src/fixture.js`, `src/github.js`, `src/postgres-store.js`, `src/migrations.js`, `src/db-role.js`, `src/temporal/workflows.js`, `src/temporal/activities.js`, `src/temporal/orchestrator.js` |
| Persistence | `db/migrations/`, JSONL implementation in `src/server.js`, `scripts/init-db.js`, `scripts/create-app-role.js`, `scripts/backup-db.js`, `scripts/restore-db.js` |
| Deployment | `docker-compose.yml`, `Dockerfile.api`, `Dockerfile.worker`, `.env.example`, `.dockerignore`, `.gitignore` |
| Tests | `test/*.test.js` including `test/e2e-postgres.test.js` and `test/temporal.test.js`, `playwright.config.js`, `tests/smoke.spec.js` |
| Package graph | `package.json`, `package-lock.json` |
| Knowledge graph | `graphify-out/graph.json`, `graphify-out/GRAPH_REPORT.md` (refreshed during this report) |

### 2.2 Execution evidence

| Check | Result | Interpretation |
|---|---|---|
| `npm test` without database | 148 tests: 130 pass, 18 skipped, 0 failed | Default suite passes; PostgreSQL store/RLS tests, the API-plus-PostgreSQL end-to-end file, the five opt-in Temporal tests, and the seven opt-in worker Chromium tests skipped by design (2026-11-08). Includes worker-pool all-full and dispatcher capacity-defer tests, malformed-run-ID, duplicate-worker-URL, and traversing-repository tests, an authenticated `/audit-events` read plus its empty JSONL-mode fallback, exact Bearer-header enforcement, fail-closed run-creation audits, a symlinked-run-directory artifact rejection, the non-durable pump re-checking cancellation after persist, worker `429` capacity classification, and text-redaction unit tests |
| `test/capacity.test.js` | 4 pass | Admission-gate bounds, queued admission, overflow rejection, and abort-while-queued behavior |
| `npm test` with `WORKER_BROWSER_TEST=1` | 137 tests: 126 pass, 11 skipped | Re-executed 2026-11-08 after reinstalling Chromium build 1194; includes real Chromium parallel admission (two concurrent runs, third rejected `429`), age-retention evaluation at prune time, artifact size-quota pruning, worker metric counters, same-run duplicate serialization, the bounded lock-waiter overflow `429`, replacement of a pre-existing same-run artifact directory, deterministic evidence fields, uncaught-page-error failure with redaction, and informational console errors |
| `node --test test/backup.test.js` | 7 pass | Backup config validation, `PG*` env decoding, pruning, fake-`pg_dump` success, partial-output cleanup, empty-output rejection, and `0600` dump-file permissions pass |
| `node --test test/restore.test.js` | 4 pass | Restore target/file/confirmation validation, missing/empty-file rejection before spawn, safe `pg_restore` arguments with credentials only in the environment, explicit `--dbname`, atomic `--single-transaction`, and failure reporting pass |
| Live backup | Pass | `npm run db:backup` produced an 8,294-byte custom-format dump on 2026-11-02 and a 12,959-byte dump on 2026-11-03 against disposable clusters; a retention=1 run on 2026-11-02 left exactly one dump |
| Live restore drill | Pass | `npm run db:restore` with `--single-transaction` into a scratch database restored run rows, all six migration versions, and `relrowsecurity`/`relforcerowsecurity`; a repeat restore over the populated target also succeeded |
| `npm run db:init` / `db:role` on fresh database | Pass | Applied migrations 001–007; created `agnos_app` with `rolsuper=f`, `rolbypassrls=f`, `rolinherit=f`, zero memberships, `INSERT`/`SELECT`/`UPDATE` on `runs`, and `INSERT`/`SELECT` on `audit_events` |
| `WORKER_BROWSER_TEST=1 node --test test/worker-browser.test.js` | 7 pass | Hardened worker completed a real Chromium run with service-worker, WebSocket, and cross-origin blocking; stale and oversized artifact directories pruned; an artifact directory created after worker startup was removed once it exceeded age retention; a pre-existing `failure.png` in the target run's directory was replaced, so the result listed only the current attempt's artifacts. Another test ran two concurrent Chromium runs at `WORKER_MAX_CONCURRENCY=2`, observed `active=2`, rejected a third request with `429`/`retry-after: 1`, kept both run directories, and reported `agnos_worker_runs_total{status="passed"} 2` plus one admission rejection. A further test sent two concurrent requests with the same run ID at `WORKER_MAX_CONCURRENCY=2`; both returned `passed`, the fixture observed one request in flight at a time, and only one artifact directory existed for that run ID. A final test filled the per-run lock waiter bound and observed `429` overflow. New tests assert `finalUrl`, `httpStatus`, `readyState`, empty `consoleErrors`/`pageErrors`, failure on an uncaught page error carrying a bearer token with the token absent from the response and `result.json`, and informational console errors that do not fail the run (2026-11-08)
| `npm test` with `TEST_DATABASE_URL` | 137 tests: 125 pass, 12 skipped | Re-executed 2026-11-08 and previously on 2026-11-06, 2026-11-05, 2026-11-04, 2026-11-02, and 2026-11-03 against disposable PostgreSQL 17.11 clusters: tenant-scoped listing, delivery lookup, claim, heartbeat, cancellation notification, requeue, stale-claim fencing, idempotent completion, lease recovery, migrations, dead-letter transitions/retry, tenant-scoped audit reads and writes, audit RLS insert rejection, non-superuser RLS, and `claimRun`/`attachWorkflow` all pass. The 2026-11-04 run adds capacity deferral: a deferred run is re-claimed with the same attempt count, and a defer with the stale claim is rejected. The 2026-11-02 run caught a `jsonb` parameter cast failure in `complete()` for null results, fixed before the final pass |
| `node --test test/temporal.test.js` with `TEMPORAL_ADDRESS=127.0.0.1:7233` | 5 pass | Live Temporal tests against a local headless dev server (CLI 1.10.0): a passing run reaches `passed` through one claim and one completion; a `RetryableError` requeues once and the second attempt passes; a `CapacityError` defers without consuming an attempt; a mid-execution cancellation observed on heartbeat aborts the attempt and finalizes `canceled`; a pre-attempt cancellation ends `canceled` without executing (2026-11-08) |
| `TEST_DATABASE_URL=... node --test test/e2e-postgres.test.js` | 4 pass, repeated 3x | API plus real PostgreSQL dispatcher: accepted run completes with one attempt and is visible through read/list endpoints; `RetryableError` requeues once and passes on attempt 2; `CapacityError` defers through SQL with `attempts=0` and no `requeue`; a queued cancellation before the dispatcher starts never executes (2026-11-06) |
| `npm test` with `TEST_DATABASE_URL`, `TEMPORAL_ADDRESS`, and `WORKER_BROWSER_TEST=1` | 137 tests: 137 pass, 0 skipped | Combined suite on a disposable PostgreSQL 17.11 cluster with Chromium build 1194 installed and a live local Temporal dev server; all PostgreSQL, Temporal, worker, Chromium, and unit tests pass together (2026-11-08) |
| Full local validation, 2026-11-27 / PR #9 | Pass | Pre-merge validation of GitHub webhook tenant routing: full unit suite 198 tests, 179 passed, 19 environment-dependent skips; the focused signed-webhook/principal/installation/tenant-routes group (26 tests) passes including configuration parsing and constructor rejection of routes without a tenant store; `test/e2e-postgres.test.js` re-ran against a disposable local PostgreSQL 17 cluster with all 5 integration tests passing; `npm run ci:local` finished RESULT: PASS (typecheck, frontend build, console browser tests, syntax checks, dependency audit, unit tests, and default/temporal/backup Compose config) |
| `npm run ci:local` | Partial local validation; remote CI is green | Merged GitHub Actions runs `45937400583` (PR #1), `46021659324` (PR #7), and `46045905512` (PR #9) each passed all eight jobs, including unit, PostgreSQL, browser, Compose runtime smoke, Temporal, Docker build, and image scan; PR #9's unit job includes the new repository-tenant webhook routing coverage. The scoped Tailwind 3/Picomatch development-dependency audit exception remains under review. |
| Scheduled backup profile | Pass | `docker compose --profile backup` booted the `backup` service alongside the default stack on `API_PORT=14000`; the API healthcheck reported `healthy`; dumps appeared as `agnos-<UTC>.dump`, mode `0600`, custom format, and retention pruned to seven files; the stack and volumes were removed afterwards (2026-11-08) |
| Historical live Temporal full-stack drill | Pass | API on port 4001 with `RUN_ORCHESTRATOR=temporal` and a non-superuser `agnos_app` PostgreSQL role, fresh fixture on 4174, real Chromium worker on 4101, local headless Temporal dev server. `POST /runs` returned `202`; the run reached `passed` in about 1 second; `result.json` (100 bytes) and `trace.zip` (3,377 bytes) downloaded with HTTP 200. Temporal describe showed WorkflowId equal to the run ID, Type `runWorkflow`, TaskQueue `agnos-runs`, Status `COMPLETED`, Result `"passed"`. The PostgreSQL row had `workflow_id` set, `attempts=1`, `completion_attempt=1`, and cleared `worker_id`/lease. A second run canceled immediately ended `canceled` in PostgreSQL with `cancel_requested_at` set and no live lease; Temporal recorded `COMPLETED` with Result `"canceled"` because the workflow finalizes cancellation inside a non-cancellable scope and returns (not Temporal status `CANCELED`). Existing services on 4000/4100/4173 were untouched; the drill ports and temporary containers were removed (2026-11-06) |
| Temporal auto-setup image | Pass (standalone and full profile) | `temporalio/auto-setup:1.25.2` booted against a disposable `postgres:17-alpine` container on 2026-11-06; on 2026-11-08 the full `temporal` Compose profile booted with API, worker, fixture, PostgreSQL, Temporal, and Temporal UI, and a smoke run completed through Temporal with a `passed` workflow result and a 200 artifact download |
| Temporal full-profile Compose drill | Pass | `docker compose --profile temporal` with `RUN_ORCHESTRATOR=temporal` and `TEMPORAL_ADDRESS=temporal:7233`: `POST /runs` returned `202`, the run reached `passed` in about 2 seconds, `result.json` downloaded with HTTP 200, `temporal workflow describe` showed workflow ID equal to the run ID, type `runWorkflow`, task queue `agnos-runs`, status `COMPLETED`, result `"passed"`, and the PostgreSQL row had `attempts=1`, `completion_attempt=1`, `workflow_id` set, and no live lease. The first boot exposed an API image failure: `node:22-alpine` cannot load Temporal's glibc-only `@temporalio/core-bridge` native module; the API image now uses `node:22-bookworm-slim`. The drill stack and volumes were removed after verification (2026-11-08) |
| `node --check` | Pass for edited modules and frontend script | No syntax errors |
| Frontend browser E2E | Pass | Landing, login, and console load with CSP; invalid, network-failure, and valid token paths; console launch, auto-select, status polling, artifact download, and sign-out; no horizontal overflow at 320/360/390/768/1024/1440/1920; rendered text contrast maintained in all four page states. On 2026-11-05 a Playwright run against a synthetic API verified the new panels: two audit events rendered newest-first with outcome tones and denial reason, a dead-lettered `acme/app#42` report rendered with its last error, clicking Retry sent `POST /runs/:id/status-report/retry`, received `202`, removed the row, showed the empty state, and produced a confirmation notice, with no browser console errors |
| Historical native Playwright pass path | Run `passed`; `result.json` was downloadable; `trace.zip` was retained locally but is not listed or downloadable now | Browser execution and authenticated artifact retrieval work |
| Native Playwright failure path | Run `failed`; artifacts `failure.png`, `result.json`, `trace.zip` | Failure evidence capture works |
| Cancellation abort path | `202` on cancel, final run `canceled` with `cancelRequestedAt`; worker result document `canceled`/`Canceled` | API abort reaches the worker; worker closes the run's context and records cancellation |
| PostgreSQL restart test | Same run restored after API restart; status `passed`; artifact download still works | Durable run state survives process restart |
| `docker-compose config` | Valid for the default and `temporal` profiles | Compose YAML resolves with throwaway env after adding CPU/memory/PID limits, the worker healthcheck, shared UID, configurable `API_PORT`, the API edge network, and the optional Temporal services; the full non-Temporal stack was booted on 2026-11-04 with `API_PORT=14000`. The full `temporal` profile with API and worker booted end-to-end on 2026-11-08 after the API image moved from Alpine to Debian slim, and the default profile also booted again on 2026-11-08 with a passing run and a `200` artifact download on the Debian image. Rebuilt after the API image default user changed to 1001: `migrate` exited 0, API and worker reported UID 1001, a smoke run passed, and `result.json` downloaded with HTTP 200. After splitting the worker onto a fleet-only network, another boot produced a passing run and `200` artifact download, and DNS lookup of `postgres` from the worker failed |
| GitHub App | Mock GitHub API only | JWT, token cache, validation, pending/final status bodies, ordered per-run reports, and rate-limit/5xx retry verified; live GitHub App not tested |

### 2.3 Environment used

| Component | Version/result |
|---|---|
| Node.js | v26.12.1 during verification; package requires `>=22` |
| npm | 11.20.0 |
| Playwright | `@playwright/test` 1.56.1 |
| PostgreSQL driver | `pg` 8.23.1 |
| PostgreSQL test instance | PostgreSQL 17.11 (Homebrew, aarch64) on a disposable `/tmp` cluster at port 55432; `initdb -A trust`, local connections only |
| PostgreSQL client tools | `pg_dump` 17.11 and `pg_restore` 17.11 used for the live drill |
| Container runtime | Docker 29.5.3; the non-Temporal Compose stack booted locally on 2026-11-04, and the full `temporal` profile (API, worker, fixture, PostgreSQL, Temporal, Temporal UI) booted on 2026-11-08; config was also validated with `docker compose config` |
| Temporal | CLI 1.10.0 with a headless dev server on loopback `127.0.0.1:7233` used for live adapter tests and native drills on 2026-11-06 and 2026-11-08; SDK packages pinned to 1.25.0; `temporalio/auto-setup:1.25.2` image boot-tested standalone on 2026-11-06 and in the full Compose profile on 2026-11-08 |
| Git | Repository initialized on branch `master`; **zero commits**; 20 untracked top-level paths at snapshot |

The zero-commit state is itself a stage risk: there is no reviewable history, no tagged baseline, and no way to diff this report against an earlier version.

---

## 3. System topology

```mermaid
flowchart LR
  Browser[Operator browser] -->|public landing / login| API[API :4000]
  Dev[Developer / curl] -->|Bearer token| API[API :4000]
  GH[GitHub] -->|HMAC-signed pull_request webhook| API
  API -->|queued run| Store[(JSONL or PostgreSQL)]
  API -.->|RUN_ORCHESTRATOR=temporal| Temporal[Temporal :7233 optional]
  Temporal -->|workflow activities claim/complete| Store
  API -->|POST /execute/smoke| Worker[Worker :4100]
  Worker -->|Playwright Chromium| Fixture[Fixture / configured SUT]
  Worker -->|trace, screenshot, result| Artifacts[(Artifact directory / volume)]
  API -->|authenticated artifact read| Artifacts
  API -->|App JWT → installation token → commit status| GHAPI[GitHub REST API]
  Store -->|restore on boot| API
```

### 3.1 Services

| Service | Default binding | Responsibility | Current isolation |
|---|---|---|---|
| API | `127.0.0.1:4000` native; `0.0.0.0:4000` in Compose via `HOST` | Auth, run creation, webhook verification, persistence, artifact serving, GitHub status, public landing/login/console assets | Separate container in Compose; read-only root filesystem; capability drop; loopback host publish |
| Worker | `127.0.0.1:4100` native; `0.0.0.0:4100` in Compose via `WORKER_HOST` | Browser execution, bounded admission, per-process same-run serialization, capacity health, and evidence capture | Separate container; read-only root filesystem; capability drop plus `cap_add: [SYS_CHROOT]`; `user: pwuser`; `AGN_CHROMIUM_SANDBOX=true`; `shm_size: 2gb`; attached Playwright seccomp profile; fleet + SUT networks |
| Fixture | `127.0.0.1:4173` native; Compose network `fixture:4173` via `FIXTURE_HOST=0.0.0.0` | Deterministic HTML page with non-empty title | SUT network only; read-only; capability drop |
| PostgreSQL | Compose network only | Optional durable run store and, in Temporal mode, the source of truth | Internal `control` network; no published port |
| Temporal | Compose network only (`temporal:7233`) | Optional workflow orchestration behind the `temporal` profile; gRPC is not host-published | Separate containers on `control`; `temporal-ui` is loopback-published on `127.0.0.1:${TEMPORAL_UI_PORT:-8233}` and joins `control` plus `edge` |
| Artifact store | Native `./data/artifacts`; Compose `run_artifacts` volume | Per-run evidence directory | API read-only mount; worker read-write mount |

The worker now binds loopback by default in native mode; Compose explicitly sets `WORKER_HOST=0.0.0.0` for service-to-service access. It still requires a bearer token and has no host-published port in Compose.

The fixture also binds loopback by default; Compose sets `FIXTURE_HOST=0.0.0.0` so `fixture:4173` is reachable from the worker container. The Compose worker target is `COMPOSE_SUT_BASE_URL` (default `http://fixture:4173`), separate from the native `SUT_BASE_URL` (`http://127.0.0.1:4173` in `.env.example`). The Compose stack was booted on 2026-11-04; the worker reached the fixture and completed a smoke run.

### 3.2 Networks in Compose

- `control`: API, PostgreSQL, the one-shot migrate service, and the optional Temporal services. Internal network, no host publish except the API loopback mapping and the loopback-published Temporal UI.
- `fleet`: API and worker. Internal network carrying dispatch and health probes only.
- `sut`: fixture and worker. Internal network.
- `edge`: API only. Non-internal network used for the loopback-published API port and optional GitHub API egress.
- The worker bridges the fleet and SUT networks by design: it must receive API commands and reach the SUT. It is not attached to the control network that carries PostgreSQL.
- PostgreSQL is on `control` only. API reaches it by service name. Optional Temporal services are also on `control`; gRPC is not host-published, and only the UI has a loopback host port.

---

## 4. Capability scorecard

Legend: **Implemented** = exercised and working within stated limits; **Partial** = exists but missing a material part; **Absent** = no runtime implementation.

| Capability | Status | Evidence / limit |
|---|---|---|
| Loopback API with bearer auth | Implemented | Exact `Bearer <token>` header and SHA-256 digest comparison with a constant-time check; distinct API/worker tokens; token minimum 32 chars |
| Landing, login, and console frontend | Implemented | Same-origin React bundle (`/client.js`) built by esbuild, Tailwind-generated CSS (`/tailwind.generated.css`), exact-path public assets, strict CSP; landing/login keep static shells with LiquidText footers; login validates `GET /health` and stores the token in `sessionStorage`; console launches smoke runs with optional bounded inert `conversationContext`, polls status, cancels active runs, lists history, downloads artifacts, reads the newest audit events, and retries dead-lettered GitHub status reports; no account system |
| Fixed `smoke` suite input | Implemented | Only `{"suite":"smoke"}` plus optional bounded inert `conversationContext` accepted; arbitrary targets and extra fields rejected |
| Signed GitHub webhook ingress | Partial | HMAC-SHA256 (with optional previous-secret rotation), event/action filtering, delivery dedupe, repository-to-tenant routing through `GITHUB_TENANTS` with immutable numeric installation/repository bindings when the registry is configured, lifecycle-triggered token invalidation and active-run cancellation, and per-IP/per-installation rate limiting; bindings/lifecycle state are in-memory, and no App registration flow or replay timestamp |
| GitHub App commit status | Partial | RS256 App JWT, cached installation token resolved per run, pending and final statuses for any tenant-routed run, bounded retry for 429/rate-limited 403/5xx, ordered per-run updates, persisted last error, dead-letter listing, and operator retry; mock-tested; no live call |
| JSONL run store | Implemented | Append-only; queued runs requeue on restart, running runs become interrupted; single-process assumptions |
| PostgreSQL run store | Partial | Versioned checksummed migrations, forced RLS, upsert, tenant filter, tenant-scoped listing, delivery uniqueness, cancellation request state; non-owner `NOSUPERUSER`/`NOBYPASSRLS` app role; integration assertions executed on PostgreSQL 17.11 on 2026-11-02 |
| Durable workflow/orchestration | Partial | PostgreSQL leased claims, persisted attempts, bounded transient retries, lease heartbeats, cancellation with local request abort, tenant-scoped notification push, and heartbeat fallback, stale-claim fencing, idempotent completion for the accepted attempt, expired-lease recovery, capacity-aware health-probe routing across a `WORKER_URLS` fleet with local in-flight reservations and no-attempt-consuming deferral when every healthy worker is full, durable-mode run list/read/cancel/artifact lookups, PostgreSQL-backed webhook delivery replay, boot/interval GitHub final-status reconciliation with persisted attempts, and bounded dispatch concurrency (`RUN_CONCURRENCY`). JSONL remains a serialized in-process queue and has no deferral path; artifact reconciliation remains local-filesystem-only. An optional Temporal adapter is listed separately below |
| Temporal orchestration adapter | Implemented (optional mode) | Optional `RUN_ORCHESTRATOR=temporal`; one workflow per run with workflow ID equal to the run ID on task queue `agnos-runs`, PostgreSQL as source of truth, dispatcher disabled, start failure marks the run failed and returns `503`, idempotent boot starts, `TEMPORAL_RECOVERY_MS` expired-lease recovery, and best-effort Temporal cancellation. Live tests (5), the 2026-11-06 native drill, and the 2026-11-08 full `temporal` Compose profile drill passed, including mid-execution cancellation finalized from the PostgreSQL flag. Cancellation remains cooperative for a wedged worker, and no live GitHub App was exercised |
| Isolated Playwright worker | Partial | Separate process/container, fixed target, all-page origin blocking, service-worker blocking, WebSocket close, browser-worker test, bounded in-process admission (`WORKER_MAX_CONCURRENCY`, `WORKER_MAX_QUEUE`) with `429` overflow, bounded per-run lock waiters (`WORKER_MAX_LOCK_WAITERS`) with `429` overflow, per-process same-run duplicate serialization, bounded Chromium launch (`BROWSER_LAUNCH_TIMEOUT_MS`), capacity health and Prometheus metrics, one reusable Chromium process with per-run contexts, and capacity-aware API routing across worker URLs; no cross-worker same-run coordination, pre-warmed Kubernetes pool, enforced OS sandbox, or network-level egress policy |
| Deterministic tests | Partial | One smoke journey with deterministic page-error, console-error, same-origin request-failure, title, origin, and HTTP-status evidence; a broader multi-journey suite is absent |
| Artifact capture | Partial | Failure screenshot and result JSON are listed/downloadable; `trace.zip` is retained locally but not listed or downloadable; local filesystem, count-based plus 30-day age retention and optional byte quota |
| Authenticated artifact retrieval | Implemented | Bearer auth, allowlist, path containment, required real run directory (lstat, symlink rejected as `run_dir_unsafe`), no-follow file opening so symlinks cannot be served, streaming, attachment headers |
| GitHub PR status/target link | Partial | Pending then final status, bounded retry, optional run URL; statuses report for `GITHUB_TENANTS`-routed runs through their bound installations; live App untested and link requires API bearer token |
| Tenant isolation | Partial | PostgreSQL forced RLS; non-superuser non-owner app role, privileged-role startup rejection, startup verification of `relrowsecurity`/`relforcerowsecurity`/tenant policy on both tables, tenant-bound API principals, per-tenant store routing, repository-mapped webhook routing with per-route installation binding, role-based write authorization, and API boundary tests exist; static tenant configuration, one shared webhook secret and GitHub App credential set across tenants, and one-tenant Temporal mode remain; PostgreSQL multi-tenant integration coverage passed in PR #7 CI, while external deployment remains unvalidated |
| Audit events | Partial | PostgreSQL `audit_events` with forced RLS, append-only app grants, API writes for run creation/cancellation/artifact download/status-report retry, fail-closed run creation and artifact download, and authenticated `GET /audit-events`; no retention, export, alerting, or JSONL audit |
| Ephemeral environments / CoW data | Absent | Manual SUT only; fixture is the demo target |
| Model gateway / BYOK | Absent | No model calls at all |
| Triage / repair | Absent | No classifier, clean-room, quarantine, or patch flow |
| CI/CD | Partial | GitHub Actions runs `46021659324` (PR #7) and `46045905512` (PR #9) each passed all eight jobs: dependency audit/unit, PostgreSQL, Chromium browser, Compose config/runtime, Temporal, Docker build, and image scan; SBOM and artifacts are included. Image signing and external deployment remain absent |
| Observability | Partial | Authenticated Prometheus counters, durable queue and GitHub status-report gauges, cancellation-listener gauges, store-aware health check, per-response `x-request-id` correlation, structured JSON request/lifecycle logs with secret redaction; no tracing, log shipping/retention, dashboards, alerts, or persistent metrics |

---

## 5. Component deep dive

### 5.1 API server (`src/server.js`)

`createApi()` is the control-plane core. It receives a token, worker token, store, executor, optional GitHub webhook secret, optional installation ID, and artifact directory.

#### Routes

| Method | Path | Authentication | Body limit | Behavior |
|---|---|---|---|---|
| `POST` | `/webhooks/github` | HMAC-SHA256 signature | 1 MiB | Verify signature, filter event/action, validate PR fields, create run |
| `GET` | `/` | Public | None | Landing page from `public/index.html` |
| `GET` | `/login` | Public | None | Token login page from `public/login.html` |
| `GET` | `/console` | Public shell; API calls require bearer | None | Console page from `public/console.html`; shows a sign-in gate without a token |
| `GET` | `/styles.css`, `/theme.css`, `/client.js`, `/tailwind.generated.css` | Public | None | Shared frontend assets; exact paths only; `app.js`/`session.js` are bundled into `client.js` at build time |
| `GET` | `/health` | Bearer | None | Pings the durable store when supported; returns `{status:"ok"}` or `503 {status:"degraded"}` |
| `GET` | `/metrics` | Bearer | None | Prometheus text: accepted/completed runs, run-duration summary, uptime; durable-mode tenant queue counts, oldest-queued age, and GitHub pending/exhausted status reports when the store supports them |
| `GET` | `/audit-events` | Bearer | None | Newest 100 tenant audit events; empty in JSONL mode |
| `GET` | `/github/status-reports/dead-letters` | Bearer | None | Last 100 exhausted GitHub final-status reports with attempts, dead-letter timestamp, and last error; empty in JSONL mode |
| `POST` | `/runs/:id/status-report/retry` | Bearer | None | Clears dead-letter state and immediately republishes; `409` when the run is not dead-lettered |
| `POST` | `/runs` | Bearer | 16 KiB | Accepts only `{"suite":"smoke"}` |
| `POST` | `/runs/:id/cancel` | Bearer | None | Cancels a queued run or requests cooperative cancellation of a running run; terminal runs return 409 |
| `GET` | `/runs` | Bearer | None | Returns last 100 runs, oldest first; PostgreSQL in durable mode, otherwise in-memory |
| `GET` | `/runs/:id` | Bearer | None | Returns one public run |
| `GET` | `/runs/:id/artifacts/:name` | Bearer | None | Stream a listed artifact |

The public `GET` paths are served before authentication from an exact-path allowlist; no directory or arbitrary static-file route exists. After those paths, all API routes, including `/health` and `/metrics`, authenticate only an exact `^Bearer <token>$` header and compare SHA-256 digests with `timingSafeEqual`. Missing/weak tokens fail startup. API and worker tokens must differ. Static responses set a strict CSP (`default-src 'self'`, no inline script/style), `cache-control: no-store`, `x-content-type-options: nosniff`, `x-frame-options: DENY`, and `referrer-policy: no-referrer`. JSON responses set content type, `cache-control: no-store`, `nosniff`, `DENY`, and `no-referrer`; the artifact streaming response sets `nosniff` and `no-store` but not the frame/referrer headers. Every response sets `x-request-id`: a supplied value matching `[A-Za-z0-9_-]{8,64}` is echoed, otherwise a UUID is generated; the handler's catch logs that ID with method, path, and message for unexpected 500s.

When the store supports `recordAudit`, the API awaits an audit insert before responding for run creation (`api` or `github`), cancellation (accepted or denied), artifact download (succeeded or denied with a reason), and status-report retry (accepted or denied). Audit writes carry the request ID and minimal detail such as trigger, repository, previous status, or artifact name. Artifact-download audit failures return `503` before any bytes are served. Run creation also fails closed: the audit is written before create, and a failure returns `503` for both API and webhook paths. The documented trade-off is that an accepted audit row can precede a failed persist. Cancellation and status-report retry audit failures are logged and do not fail the request. Audit detail is capped at 4,096 characters and never includes tokens, artifact content, or page data. JSONL mode skips audit writes.

#### Run creation and execution

1. `POST /runs` validates the body object and suite.
2. `createRun()` builds `{id, suite, status:"queued", createdAt, attempts:0, maxAttempts}` and persists it.
3. The run enters the in-memory `Map`.
4. JSONL mode: `schedule()` adds the run to a serialized in-process queue; one run executes at a time. PostgreSQL mode: the dispatcher atomically claims up to `RUN_CONCURRENCY` (default 1, maximum 64) due runs with `FOR UPDATE SKIP LOCKED`, sets `running`, increments `attempts`, and writes a lease deadline for each. A freed slot triggers another claim before the poll interval. In Temporal mode no dispatcher is created; `createRun` starts one workflow with workflow ID equal to the run ID. A start failure marks the run failed and returns `503`.
5. `executeOnWorker()` POSTs `{runId}` to `/execute/smoke` on the worker selected by the fleet pool (or `WORKER_URL`) with an `EXECUTE_TIMEOUT_MS` abort timeout (default 120000, range 5000-600000). `src/worker-pool.js` refreshes each worker's authenticated `/health` every `WORKER_HEALTH_MS` (default 10,000 ms), excludes workers whose last probe failed, prefers the least-loaded worker with free capacity by reported active runs plus local reservations, and falls back across all workers if every probe fails. When at least one healthy worker exists and every healthy worker is full (`reportedActive + reserved >= maxConcurrency`), `pick()` returns null without reserving; `executeRun` throws `CapacityError` before registering an active execution. Workers with unknown `maxConcurrency` stay available. The reservation is released when the request finishes.
6. On a valid worker response, status becomes `passed` or `failed`, artifacts are sanitized, and result/error is recorded.
7. Transport errors, HTTP 408/5xx, invalid JSON, and invalid worker results are retryable. A worker HTTP `429` is a capacity rejection: `executeOnWorker` throws `CapacityError`, so in PostgreSQL mode the dispatcher defers without consuming an attempt. A worker-returned test `failed` is deterministic and is not retried. Retries use exponential backoff up to `RUN_MAX_ATTEMPTS`; PostgreSQL requeues with a future `next_attempt_at`. A `CapacityError` from the fleet pool takes a separate PostgreSQL path: the dispatcher calls `store.defer()` with a flat `RUN_RETRY_BASE_MS` delay, raised to at least one dispatcher poll interval so a zero retry base cannot busy-loop, returns the run to `queued` with decremented `attempts`, and consumes no attempt. If `defer()` returns false, the dispatcher refreshes and either cancels or logs and returns; lease-expiry recovery owns the run. JSONL mode has no `defer()` and falls through to the ordinary retryable path.
8. A crashed PostgreSQL API leaves a running row with an expired lease; the dispatcher requeues it if attempts remain, otherwise marks it `interrupted`. A cancellation-requested lease becomes `canceled` on recovery. Completion and requeue are accepted only when the row still has the same `worker_id`, `attempts`, and a lease not yet expired; a stale claim cannot finalize or requeue a newer attempt. Completion stamps the accepted attempt, so retrying the same claim returns the existing terminal row; the dispatcher also reads that row back if the completion request throws after commit. JSONL and terminal persistence remain single-process.
9. `POST /runs/:id/cancel` marks queued runs `canceled` immediately and runs the terminal completion hook (metrics plus GitHub final status). Running runs get `cancelRequestedAt`; the next heartbeat or final completion observes it, suppresses retries, and forces terminal status `canceled` even if the worker returns `passed` or `failed`. The API aborts the active worker request, asks the Temporal orchestrator for a best-effort workflow cancel when configured, and the worker closes the run's browser context when the client connection closes. If another API process owns the run, its cancellation listener receives the tenant-scoped notification and aborts its local worker request; the next heartbeat is the fallback. A wedged or non-cooperating worker is not forcibly killed. The non-durable pump re-checks `cancelRequestedAt` after persisting the running transition and before executing, so a cancellation that lands in that window skips execution.
10. GitHub runs enqueue a pending commit status after persistence and a final status after terminal completion. Reports are serialized per run so pending cannot arrive after success. GitHub 429, rate-limited 403, and selected 5xx responses retry with bounded backoff; final failure is logged without changing the run result. Durable dispatcher completions and lease-recovery terminal transitions use the same completion hook, so process-local completion and duration metrics are counted in PostgreSQL mode as well as JSONL mode.
11. `/health` pings the PostgreSQL store per request and returns 503 if it fails. `/metrics` reads in-process counters and, in durable mode, one tenant-scoped aggregate query for current status counts and oldest queued age. Queue-stat failure is logged and omitted; the scrape still succeeds.

Execution is in-process and best effort in both stores. JSONL mode requeues persisted `queued` runs on boot and marks `running` runs `interrupted` unless cancellation was requested; transient failures are retried in-process but not recovered after a crash. PostgreSQL mode claims runs with a lease, persists attempts, extends the lease with a heartbeat, requeues retryable failures, recovers expired leases, and honors cancellation requests. A worker that continues after the `EXECUTE_TIMEOUT_MS` request timeout is not killed by the API; a stale lease is reclaimed after it expires. Explicit cancellation aborts the active API-to-worker request, including when the request belongs to another API process and that process receives the PostgreSQL notification or observes the flag on its next heartbeat. A non-cooperating worker process can still outlive it.

#### Boot restore

`restoreRuns()` reads all runs from the store into the in-memory Map. In JSONL mode it converts `running` runs to `interrupted`, or `canceled` when a cancellation was requested, and persists that terminal state; queued runs are passed to `resume()`. In PostgreSQL mode it leaves running rows alone; the dispatcher calls `recoverExpiredLeases()` before each claim, requeues expired leases when attempts remain, marks exhausted leases `interrupted` or `canceled` according to the cancellation request, and claims due queued runs. In Temporal mode the dispatcher is absent: queued runs restored at boot are started idempotently, while a `TEMPORAL_RECOVERY_MS` interval calls `recoverExpiredLeases()` and starts recovered queued runs or reports recovered terminal runs to the completion hook. Durable-mode API reads no longer depend on the restored Map, but boot still loads the full history for webhook delivery lookup and local state. Terminal GitHub runs persist final-status delivery state; boot and a periodic sweep (`GITHUB_RECONCILE_MS`, default five minutes) republish unreported statuses up to five attempts per run. After restore, `startArtifactReconciliation()` runs `reconcileArtifacts()` immediately and schedules it every `ARTIFACT_RECONCILE_MS` (default five minutes): for each terminal run whose persisted `artifacts` list is empty, it reads `<ARTIFACT_DIR>/<run.id>`, keeps regular files whose names pass the artifact allowlist, sorts them, and persists the run when files are found. Missing directories, running/queued runs, symlinks, subdirectories, and runs that already list artifacts are left unchanged. It is add-only and terminal-run-only and reads only the local filesystem; it does not delete stale names or recover artifacts in PostgreSQL when the API runs without an artifact-directory mount.

#### Public vs internal fields

`publicRun()` exposes:

`id`, `suite`, `status`, `createdAt`, `startedAt`, `finishedAt`, `result`, `error`, `trigger`, `repository`, `pullNumber`, `headSha`, `artifacts`, `cancelRequestedAt`.

It deliberately does not expose `delivery`, `event`, `action`, `installationId`, `tenant`, `attempts`, `maxAttempts`, `nextAttemptAt`, `leaseExpiresAt`, `workerId`, or `workflowId`. Those remain internal/persisted fields.

#### List semantics

With a durable store that implements `listRuns`, `GET /runs` selects the newest 100 tenant-scoped rows by `created_at` and `id`, then returns them oldest first so the console's reverse remains newest-first. JSONL mode falls back to `[...runs.values()].slice(-100)` in insertion/restore order. Neither path paginates, and the API still loads all runs into memory at boot, so very large histories increase startup time and memory.

### 5.2 Temporal orchestration (`src/temporal/`)

`RUN_ORCHESTRATOR=postgres|temporal` selects the adapter; the default is `postgres`. Temporal mode requires `DATABASE_URL` and `TEMPORAL_ADDRESS`, never starts the PostgreSQL dispatcher, and keeps PostgreSQL as the source of truth for run state. The API creates one workflow per run with workflow ID equal to the run ID on task queue `agnos-runs`; `store.attachWorkflow()` records the workflow ID before the start, and `WorkflowIdConflictPolicy.USE_EXISTING` makes a repeated start idempotent. A start failure during run creation marks the run failed and returns `503`; a boot-time start failure is logged. Queued runs restored at boot are started through the same path. A periodic `TEMPORAL_RECOVERY_MS` loop (default 30000, range 5000-3600000) calls `recoverExpiredLeases()`, then starts recovered queued runs or reports recovered terminal runs to the completion hook. Cancellation stays PostgreSQL-authoritative and additionally calls Temporal's best-effort workflow cancel; a cancellation that arrives before the first claim is finalized without executing.

| Variable | Default | Notes |
|---|---|---|
| `RUN_ORCHESTRATOR` | `postgres` | `postgres` or `temporal`; `temporal` requires `DATABASE_URL` and `TEMPORAL_ADDRESS` |
| `TEMPORAL_ADDRESS` | none | Required in Temporal mode; loopback/native or `temporal:7233` in Compose |
| `TEMPORAL_NAMESPACE` | `default` | Non-empty namespace |
| `TEMPORAL_RECOVERY_MS` | 30000 | Expired-lease recovery interval, 5000-3600000 |
| `EXECUTE_TIMEOUT_MS` | 120000 | API-to-worker request timeout, 5000-600000 |
| `WORKER_MAX_LOCK_WAITERS` | 8 | Worker-side same-run lock waiters, 0-1024 |

`src/temporal/workflows.js` defines `runWorkflow`. It owns the attempt loop, retry backoff, capacity deferral, and cancellation finalization. Each `runAttempt` activity invocation is one PostgreSQL-backed attempt with `startToCloseTimeout` 15 minutes and `heartbeatTimeout` 2 minutes; the activity retry policy is one attempt, so workflow logic, not Temporal activity retries, controls run retries. On cancellation the workflow catches the cancellation and calls `finalizeCanceled` inside `CancellationScope.nonCancellable`, with up to five activity attempts. Because the workflow finalizes cancellation and returns normally, Temporal records workflow status `COMPLETED` with result `canceled`, not `CANCELED`.

`src/temporal/activities.js` claims the run with `claimRun`, starts a PostgreSQL lease heartbeat on the configured interval capped at 30 seconds (also sending Temporal activity heartbeats), executes through the worker pool, and completes with `complete`. A retryable execution failure calls `requeue` with exponential backoff up to `RUN_MAX_ATTEMPTS`; a capacity failure calls `defer` with `capacityDelayMs` and decrements the attempt. A cancellation flag observed on heartbeat aborts the worker request and finalizes `canceled`. A lost completion response is reconciled by re-reading the row and accepting only a terminal row with the matching completion attempt. If another attempt still holds the lease, the activity returns a short retry delay rather than busy-looping.

Live tests (`test/temporal.test.js`, 5 pass) cover a passing run, one retryable requeue followed by a pass, capacity deferral without consuming an attempt, a mid-execution cancellation observed on heartbeat that aborts the attempt and finalizes `canceled`, and a pre-attempt cancellation. A full-stack drill on 2026-11-06 exercised API, fixture, real Chromium worker, non-superuser PostgreSQL role, and a local headless Temporal dev server: the run passed in about one second, artifacts downloaded with HTTP 200, and Temporal describe showed the expected workflow ID, type, task queue, `COMPLETED` status, and `passed` result; a canceled run ended `canceled` in PostgreSQL and `COMPLETED` with result `canceled` in Temporal. On 2026-11-08 the full `temporal` Compose profile booted with API, worker, fixture, PostgreSQL, Temporal, and Temporal UI: the API first exited because the Alpine image could not load Temporal's glibc-only native bridge, the API image was switched to `node:22-bookworm-slim`, and the rebuilt stack completed a smoke run with workflow ID equal to the run ID, type `runWorkflow`, task queue `agnos-runs`, `COMPLETED` status, and `passed` result; `result.json` downloaded with HTTP 200 and the PostgreSQL row showed `attempts=1`, `completion_attempt=1`, and a cleared lease. Residual risks: cancellation is cooperative, the recovery-timer path has no adversarial timing test (the loop itself is unit-tested), and no live GitHub App was exercised. SDK packages are pinned to `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, and `@temporalio/activity` 1.25.0.

### 5.3 GitHub webhook ingress

Enabled only when `GITHUB_WEBHOOK_SECRET` is set. Requirements:

- `X-GitHub-Event: pull_request`
- Actions `opened`, `reopened`, `synchronize`; other actions return `202 {"status":"ignored"}`.
- `X-GitHub-Delivery` present and at most 100 characters.
- `X-Hub-Signature-256` exactly `sha256=<64 hex characters>`.
- Raw body at most 1 MiB.
- JSON object with validated `repository.full_name`, `pull_request.number`, `pull_request.head.sha`.
- If `GITHUB_INSTALLATION_ID` is configured, `payload.installation.id` must match; otherwise `403`.

The signature is computed over the raw body with HMAC-SHA256 and compared using `timingSafeEqual`. The payload is parsed only after signature verification.

Deduplication has four layers:

1. Existing run lookup by `delivery` in the in-memory Map.
2. Durable-store lookup by `(tenant_id, delivery)` when the Map has no match.
3. `pendingDeliveries` prevents concurrent duplicate processing within one process.
4. PostgreSQL has a unique partial index on `(tenant_id, delivery)` where `delivery IS NOT NULL`.

With JSONL, deduplication across restarts exists only because runs with `delivery` are restored into the Map. With PostgreSQL, a cross-process insert race loses to the unique index; the losing request re-queries by delivery and returns the winning run with `202` instead of surfacing a duplicate-key error. Concurrent same-process duplicates still receive the placeholder `{"status":"accepted"}` response while the first request is persisting.

Webhook runs store `trigger`, `delivery`, `event`, `action`, `repository`, `pullNumber`, `headSha`, and optional `installationId`. The route returns `202` with the public run. It does not wait for execution.

### 5.4 Worker (`src/worker.js`)

The worker is a separate HTTP service with its own secret.

#### Startup invariants

- `WORKER_TOKEN` required, at least 32 characters, and not the documented placeholder.
- `WORKER_HOST` defaults to `127.0.0.1`; Compose sets `0.0.0.0` for service networking.
- `SUT_BASE_URL` required.
- Target must use `http:` and hostname exactly `127.0.0.1`, `localhost`, or `fixture`.
- HTTPS, arbitrary hosts, credentials, and other local hostnames are rejected.
- Artifact directory resolves from `ARTIFACT_DIR` (default `./data/artifacts`).
- Count retention resolves from `ARTIFACT_RETENTION_RUNS` (default 50, minimum 1).
- Optional age retention resolves from `ARTIFACT_RETENTION_DAYS` (default 30 days; non-negative number).
- `WORKER_MAX_CONCURRENCY` is an integer from 1 to 64 (default 1); `WORKER_MAX_QUEUE` is an integer from 0 to 1024 (default 8); `WORKER_MAX_LOCK_WAITERS` is an integer from 0 to 1024 (default 8).
- `BROWSER_LAUNCH_TIMEOUT_MS` is an integer from 1000 to 300000 (default 30000) and is passed to Playwright's Chromium launch.
- `ARTIFACT_MAX_BYTES` is a non-negative safe integer (default 0, size quota disabled).

#### Routes

| Method | Path | Authentication | Behavior |
|---|---|---|---|
| `GET` | `/health` | Bearer | `200 {status:"ok", active, queued, maxConcurrency, maxQueue, browserWarm}` |
| `GET` | `/metrics` | Bearer | Prometheus counters for completed runs by result and admission rejections; gauges for active runs, queued requests, browser warmth, and uptime |
| `POST` | `/execute/smoke` | Bearer | Admit, execute, and return `{status, suite, artifacts, …}` |
| other | any | Bearer checked first | `404` for non-matching routes |

#### Admission

`src/capacity.js` implements a FIFO gate. Up to `WORKER_MAX_CONCURRENCY` runs execute at once; up to `WORKER_MAX_QUEUE` further requests wait in arrival order. A request that finds both bounds exhausted receives `429 {"error":"Worker is at capacity"}` with `retry-after: 1` before any run directory is created. A queued request whose client disconnects releases its queue position without starting a browser run. Before the capacity gate, an in-process per-run lock keyed by run ID serializes duplicate requests: a second request with the same run ID waits FIFO for the first to finish, without consuming a capacity slot, and aborts its wait if the client disconnects. `WORKER_MAX_LOCK_WAITERS` (default 8, range 0-1024) bounds that waiter queue; overflow receives `429 {"error":"Worker is at capacity"}` with `retry-after: 1`. The lock is released on gate rejection, abort before execution, and run completion, and it is per worker process only. `browserWarm` reports whether the shared Chromium promise is currently cached. Capacity and run locks are process-local and in-memory.

#### Request handling

- Only an exact `^Bearer <token>$` header is accepted; the supplied token and configured token are hashed with SHA-256 and compared in constant time. Authentication precedes route matching, so `/health` and unknown paths both require it.
- `GET /health` returns capacity without touching the browser. Only `POST /execute/smoke` executes a run.
- JSON body at most 4 KiB.
- `runId` may be omitted (random UUID) but, when supplied, must match a UUID pattern and remain under the artifact root.
- The same-run lock is acquired before admission, so a duplicate request does not consume a capacity slot while it waits.
- Admission is checked before the run directory is created, so rejected work leaves no artifact directory.
- Run directory created with mode `0700`.
- If the client disconnects before the response completes, the worker aborts the run controller and closes that run's browser context. A disconnect while queued for capacity or while waiting on the same-run lock removes the waiter.
- `createServer` wraps the async handler; an unexpected post-browser filesystem error is logged and answered with `500` (or the socket is destroyed if headers were already sent) instead of an unhandled rejection.

#### Browser execution

1. Dynamic import of Playwright and headless Chromium launch on the first run; the process is then reused. The launch is bounded by `BROWSER_LAUNCH_TIMEOUT_MS` (default 30000, range 1000-300000), so a hung launch rejects, clears the cached promise, and fails the run instead of leaving the worker falsely warm. Concurrent runs share that promise and browser, each in its own context. A `disconnected` event clears the cached browser so the next run relaunches it.
2. An abort closes the run's context; a cancellation is reported as `canceled` in the local result document.
3. New browser context with service workers blocked and downloads disabled; tracing started with screenshots and snapshots. Contexts isolate cookies, storage, routes, and tracing per run.
4. Context-level route aborts every request outside the configured target origin with `blockedbyclient`, including requests from popup pages created by the test page.
5. New page; WebSocket routes are closed with code 1008 before proxying to the network.
6. `page.goto(target.href, {waitUntil:'domcontentloaded', timeout:15_000})`.
7. Navigation response must exist and the final page URL origin must equal the target origin.
8. Page title must be non-empty.
9. Deterministic evidence is assembled: `finalUrl`, `httpStatus`, `readyState` (after a bounded `load` wait), `consoleErrors` (informational, capped at 20), `pageErrors` (uncaught exceptions, capped at 20), and same-origin `failedRequests` (capped at 20), which excludes requests deliberately aborted by the off-origin route. An uncaught page error deterministically fails the run; console errors do not.
10. All free text in the result document passes through `src/redact.js` (`redactText`), which replaces authorization header values, Bearer tokens, URL userinfo, JWT-shaped strings, and standalone 32+ hex or 40+ base64url runs with `[redacted]` and truncates to a cap. Traces and screenshots are not redacted.
11. Pass or fail result is returned with duration and the artifact list.

The browser-level guard covers page requests, service workers, and WebSockets, but remains browser-level, not network-level. It does not cover DNS rebinding, browser internals, Chromium extensions, or non-browser code. The worker never receives database credentials or model-provider credentials. `test/worker-browser.test.js` exercises the guard with an opt-in Chromium run, including a second origin and a WebSocket upgrade attempt.

#### Evidence capture

In `finally`:

- On failure, full-page `failure.png` (best effort; errors ignored).
- Stop tracing to `trace.zip` (best effort; errors ignored).
- Close the run's browser context; the shared Chromium process stays up.

After `finally`:

- Write `result.json` with mode `0600`.
- List existing files in the run directory.
- Prune artifact directories by modification time, keeping the newest `ARTIFACT_RETENTION_RUNS` and deleting directories older than `ARTIFACT_RETENTION_DAYS` when configured; errors are logged and do not fail the run.
- Return `{...result, artifacts}` with HTTP 200 even when the test failed. Test failure is represented in `result.status`.

If writing `result.json`, listing the directory, or another post-browser filesystem step throws, the outer server-level catch logs the error, answers `500` when headers are not sent, and otherwise destroys the socket; the admission slot and same-run lock are released in the handler's `finally`. A partial artifact directory may remain and can be recovered by boot or periodic artifact reconciliation if the run is terminal.

#### Artifact retention

Retention is directory-count, age, mtime, and optional byte-budget based:

- Only direct child directories of `ARTIFACT_DIR` are considered.
- Directories belonging to an active run are never pruned.
- Sort descending by directory mtime.
- Delete every directory after the first N.
- If `ARTIFACT_RETENTION_DAYS` is positive, delete directories whose mtime is older than `now - RETENTION_DAYS`; the cutoff is recomputed on every prune pass, so age retention keeps working on a long-lived worker.
- If `ARTIFACT_MAX_BYTES` is positive, total the remaining inactive directories and delete oldest-first until usage fits. Active runs are exempt, so the budget can be exceeded temporarily while runs are in flight.
- Pruning is single-flight within the process: concurrent completions share one prune pass, so two runs cannot both enumerate and delete the same directories.
- No tenant-based or content-policy retention; no disk-pressure guard or alert. Runs share one Chromium process, so a browser crash or compromise affects all active contexts on that worker.
- Chromium launch is bounded by `BROWSER_LAUNCH_TIMEOUT_MS`; a real hung launch was not injected, so the timeout path is verified by configuration and normal launch tests rather than failure injection.

### 5.5 Artifact retrieval

`GET /runs/:id/artifacts/:name`:

- Requires bearer authentication.
- Run must exist in the durable store, or in memory for JSONL.
- Name must match `^[A-Za-z0-9._-]{1,128}$`, must not be `.` or `..`, and must be present in `run.artifacts`.
- The run directory must be a real directory: `lstat` is used, and a symlink or non-directory is rejected with audit reason `run_dir_unsafe`.
- Path is resolved and must remain under `<artifactRoot>/<run.id>/`.
- Target must be a regular file.
- Content type is selected by extension: JSON, PNG, ZIP, text, WebM; unknown extensions use `application/octet-stream`.
- Sends `content-length`, `content-disposition: attachment; filename="..."`, `cache-control: no-store`, `x-content-type-options: nosniff`.
- Streams the file; a stream error destroys the response.

The endpoint does not support range requests, signed URLs, HEAD, or directory listing. Run-ID routes accept only canonical lowercase UUIDs, so malformed IDs return `404` without a store query. The file path uses the stored run ID, the run directory is checked with `lstat` and must be a real directory, and the file is opened with no-follow semantics, so a symlink swap between the check and the read cannot escape the run directory. Artifact reconciliation applies the same rule and skips symlinked run directories.

### 5.6 GitHub App integration (`src/github.js`)

Configured only when all three variables are set: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_FILE`, `GITHUB_INSTALLATION_ID`. Partial configuration fails startup.

#### App authentication

- App JWT: RS256, `iat = now - 60`, `exp = now + 540`, `iss = appId` as a string.
- Header and payload base64url encoded; signature via `node:crypto` `createSign('RSA-SHA256')`.
- Installation token: `POST /app/installations/:id/access_tokens`.
- Token cache keyed by installation ID; token reused until 60 seconds before expiry; fallback cache lifetime 5 minutes if `expires_at` is invalid.
- API base must use HTTPS, except loopback HTTP (used by tests). Credentials in the URL are rejected.
- Request timeout 5 seconds.
- Up to 3 attempts for 429, rate-limited 403, and 500/502/503/504 responses. `retry-after` and `x-ratelimit-reset` are honored up to a 5-second cap; exponential backoff uses a 250 ms base. Non-rate-limited 403 and other 4xx responses are not retried. Fetch network errors also retry within the same attempt bound.
- Token response must contain a non-empty token no longer than 4,096 characters.

#### Commit status

- Validates repository, 40-hex SHA, state enum (`error`, `failure`, `pending`, `success`), description at most 140 chars, context at most 100 chars, and target URL with HTTP(S) and no credentials.
- Posts `{state, description, context, target_url?}` to `/repos/:owner/:repo/statuses/:sha`.
- `reportRun()` maps `passed → success`, `failed → failure`, `queued`/`running → pending`, and anything else → `error`.
- Context is `Agnos/smoke`.
- Descriptions are human-readable but generic: `Agnos smoke queued`, `Agnos smoke running`, `Agnos smoke passed in 1.2s`, `Agnos smoke failed; see run details`, `Agnos run canceled`, `Agnos run did not complete`. Failure details and error bodies are not published.
- GitHub API error messages expose only the HTTP status, not the response body.
- Optional `PUBLIC_BASE_URL` produces `…/runs/<id>` as `target_url`; that URL still requires bearer authentication, so GitHub users cannot open it without a token.

The API enqueues a pending report when a GitHub run is created and a terminal report when it completes or is canceled while queued. A per-run promise chain preserves ordering between pending and final status, including when pending is slow. Reporting is best effort: retries are bounded, failures are logged, and a failed report increments a persisted attempt counter and records the last error (truncated to 1,000 characters). Boot and a periodic sweep (`GITHUB_RECONCILE_MS`, default five minutes) republish unreported final statuses for terminal GitHub runs until five attempts are reached. The fifth failure sets `status_report_dead_lettered_at`, excluding the run from reconciliation. Authenticated `GET /github/status-reports/dead-letters` lists up to 100 dead letters for the tenant; authenticated `POST /runs/<id>/status-report/retry` clears the attempt count, dead-letter flag, and last error, then immediately invokes the completion hook to republish. A failed retry increments the attempt counter again and can re-enter the dead-letter set. JSONL mode has no durable dead-letter store and returns an empty list.

### 5.7 Persistence

The store is selected in `src/server.js`:

- `DATABASE_URL` set → PostgreSQL store.
- Otherwise → JSONL file store (`STATE_FILE`, default `./data/runs.jsonl`).

Both expose `restore()` and `persist(run)`. PostgreSQL adds `close()`, `ping()`, and durable queue methods.

#### JSONL store

- Append-only JSONL, one run object per line.
- Parent directory created with mode `0700`; file mode `0600`.
- `restore()` reads all lines, skips blank lines, parses each JSON, and filters rows with a string `id`.
- Updates append a new line rather than mutate the old one; restore order plus Map insertion produces last-wins behavior.
- No locking, no fsync, no atomic replace, no corruption recovery, no retention.
- Single-process only.

#### PostgreSQL store (`src/postgres-store.js`)

- `pg.Pool`, max 5 connections by default. Configurable connection timeout (5 seconds), statement/client query timeout (15 seconds), and idle timeout (30 seconds), with `application_name` set. The cancellation listener uses the same connection timeout.
- Each operation opens a transaction, runs `set_config('app.tenant_id', <tenantId>, true)`, executes parameterized SQL, commits.
- `restore()` selects explicitly by `tenant_id` and orders by `created_at ASC`; `findByDelivery()` looks up one tenant-scoped run for webhook replay.
- `persist()` performs an upsert on `id`; it updates status, timestamps, error, result, artifacts, workflow ID, environment lease, cost budget, attempts, lease, worker ID, and completion attempt. Request metadata (delivery, repository, SHA) is immutable after insert.
- `claimNext()` atomically selects one due queued run with `FOR UPDATE SKIP LOCKED`, skips cancellation-requested rows, marks it running, increments attempts, sets `started_at`, and writes `lease_expires_at` and `worker_id`.
- `claimRun(runId)` claims one specific queued run by ID with the same attempt, lease, cancellation, and `next_attempt_at` conditions as `claimNext()`, and returns the claimed row or null. It is used by Temporal activities. `attachWorkflow(runId, workflowId)` records the workflow ID and returns false when the run is not found.
- `heartbeat()` extends the lease only for the owning worker's current-attempt running row (worker ID and attempt are fenced) and returns the canonical row, including any cancellation request. `requestCancel()` marks a queued row `canceled` immediately or stamps `cancel_requested_at` on a running row, then sends `pg_notify` on a channel derived from the tenant ID.
- `subscribeCancellations()` opens a dedicated `LISTEN` connection, invokes the callback for notification payloads, and reconnects after 5 seconds if the connection fails. The listener is best effort; heartbeat processing still observes cancellation if it is unavailable. `close()` stops the listener.
- `requeue()` returns an owned, not-cancel-requested running run to `queued` with a future `next_attempt_at` and clears the lease. `defer()` does the same but is used for capacity deferral: it nulls the error and finish time, decrements `attempts` by one, and is fenced by the claiming worker ID, current attempt, and a live lease, so a no-attempt deferral cannot be applied by a stale claim. `complete()` writes a terminal status only while the row is still running, stamps `completion_attempt`, and returns the canonical row; a cancellation flag forces `canceled`. Both require the claiming `worker_id`, attempt number, and an unexpired lease. A stale claim returns null/false instead of overwriting a newer attempt. A retried completion for the already-recorded attempt returns the existing terminal row without changing it.
- `recoverExpiredLeases()` requeues expired running rows while attempts remain, marks exhausted rows `interrupted`, marks cancellation-requested rows `canceled`, and terminates queued rows that are canceled or reached the retry limit. Terminal rows returned to the dispatcher `onRecovered` hook are reported by the API as final completion.
- `assertSafeRole()` rejects a superuser, `BYPASSRLS`, table owner, or privileged-role member, then verifies that `runs` and `audit_events` each have row-level security enabled and forced and the expected `*_tenant_isolation` policy. Missing metadata fails startup.
- `ping()` runs `SELECT 1` inside the tenant transaction and backs authenticated `/health`.
- If the upsert affects zero rows (for example, a conflicting ID owned by another tenant), it throws `Run not persisted`.
- Rows are mapped back to the camelCase run shape. Attempt, lease, completion-attempt, worker, and status-report fields remain internal; `cancelRequestedAt` is exposed.

#### Schema (`db/migrations/001-runs.sql`, `db/migrations/002-run-cancellation.sql`, `db/migrations/003-run-completion-idempotency.sql`, `db/migrations/004-run-status-report.sql`, `db/migrations/005-status-report-dead-letter.sql`, `db/migrations/006-audit-events.sql`)

Table `runs`:

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` | Primary key |
| `tenant_id` | `text` | Regex-constrained; RLS key |
| `suite` | `text` | Check: only `smoke` |
| `status` | `text` | `queued`, `running`, `passed`, `failed`, `interrupted`, `canceled` |
| `created_at` | `timestamptz` | Required |
| `started_at`, `finished_at` | `timestamptz` | Nullable |
| `trigger_kind` | `text` | `api`, `github`, or null |
| `delivery`, `event`, `action` | `text` | GitHub metadata |
| `repository` | `text` | `owner/repo` |
| `pull_number` | `integer` | Positive when present |
| `head_sha` | `text` | 40 hex when present |
| `installation_id` | `bigint` | Positive when present |
| `error` | `text` | Nullable |
| `result` | `jsonb` | Passed result payload |
| `artifacts` | `text[]` | Default empty array |
| `idempotency_key`, `environment_lease` | `text` | Planned; not wired |
| `workflow_id` | `text` | Populated in Temporal mode with the workflow ID (the run ID); otherwise null |
| `cost_budget_cents` | `integer` | Planned; not wired |
| `attempts`, `max_attempts` | `integer` | Dispatch attempt tracking; max defaults to 2 |
| `next_attempt_at`, `lease_expires_at` | `timestamptz` | Retry backoff and claim lease deadlines |
| `worker_id` | `text` | API process that owns the active lease |
| `cancel_requested_at` | `timestamptz` | Set by `POST /runs/:id/cancel`; forces terminal `canceled` |
| `completion_attempt` | `integer` | Attempt whose terminal completion was accepted; positive when present |
| `status_reported_at` | `timestamptz` | Set when the final GitHub status is delivered |
| `status_report_attempts` | `integer` | Failed final-status delivery attempts; non-negative |
| `status_report_dead_lettered_at` | `timestamptz` | Set on the fifth failed delivery; excludes the run from reconciliation |
| `status_report_last_error` | `text` | Last delivery error, at most 1,000 characters |

Constraints and indexes:

- GitHub-triggered rows require delivery, repository, PR number, and head SHA.
- Unique partial index on `(tenant_id, delivery)` where delivery is not null.
- Index on `(tenant_id, created_at DESC)`.
- Partial dispatch index on `(tenant_id, created_at)` where status is `queued`; partial lease index on `(tenant_id, lease_expires_at)` where status is `running`.
- RLS enabled and forced; policy compares `tenant_id` with `current_setting('app.tenant_id', true)`.
- Store queries also filter by tenant explicitly, so isolation does not depend only on RLS.

Migrations (`src/migrations.js`) apply `db/migrations/*.sql` in lexical order under a PostgreSQL advisory lock and record `version`, SHA-256 `checksum`, and `applied_at` in `schema_migrations`. Applied files are skipped; a changed checksum fails. `001-runs.sql` remains immutable; `002-run-cancellation.sql` adds `cancel_requested_at` and replaces the status check with one that accepts `canceled`; `003-run-completion-idempotency.sql` adds `completion_attempt` and its positive-value check; `004-run-status-report.sql` adds `status_reported_at`, `status_report_attempts`, a non-negative attempt check, and a partial index for pending GitHub status reports; `005-status-report-dead-letter.sql` adds `status_report_dead_lettered_at`, `status_report_last_error` with a 1,000-character check, and a partial index for dead letters; `006-audit-events.sql` creates `audit_events`.

Table `audit_events`:

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid` | Primary key supplied by the app |
| `tenant_id` | `text` | Regex-constrained; RLS key |
| `operation` | `text` | Lowercase action such as `run.create`, `artifact.download` |
| `resource_type`, `resource_id` | `text` | `run`, `artifact`, or `status_report`; ID at most 128 chars |
| `outcome` | `text` | `accepted`, `denied`, `succeeded`, or `failed` |
| `request_id` | `text` | API correlation ID when available |
| `detail` | `jsonb` | Minimal metadata; API caps serialized detail at 4,096 chars |
| `created_at` | `timestamptz` | Default `now()` |

`audit_events` has forced RLS with the same tenant policy and an index on `(tenant_id, created_at DESC, id)`. The app role receives only `SELECT` and `INSERT`; there is no update/delete path through the application.

`scripts/init-db.js` exposes migrations as `npm run db:init`.

`src/db-role.js` creates or updates `agnos_app` as `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS`, rejects role memberships and ownership of either table, verifies forced RLS on `runs` and `audit_events`, and grants only `USAGE` on schema `public`, `SELECT`/`INSERT`/`UPDATE` on `runs`, and `SELECT`/`INSERT` on `audit_events`. `npm run db:role` requires an admin URL and `APP_DATABASE_PASSWORD` of at least 32 characters. It was re-executed on the scratch database after migration 006 and produced exactly those grants.

**Caveat:** Compose uses the bootstrap superuser only for the one-shot `migrate` service; the API connects as `agnos_app` and refuses to start if that role is privileged, owns either table, is a member of a privileged role, or if either table is missing RLS, forced RLS, or the tenant policy. The non-superuser RLS and role-safety assertions were executed on 2026-11-02 against a disposable PostgreSQL 17.11 cluster and passed. Phase 1 now authenticates configured principals to tenant IDs and roles at the API boundary and routes each tenant through a dedicated PostgreSQL store context; static membership, default-tenant webhook routing, and single-tenant Temporal mode remain.

### 5.8 Fixture and deterministic test

- `src/fixture.js` serves one HTML page on `127.0.0.1:4173` with title `Agnos local fixture`.
- Non-GET or non-`/` requests return 404.
- `tests/smoke.spec.js` uses Playwright Test to navigate to `SUT_BASE_URL` and assert a non-empty title.
- `playwright.config.js` has one worker, no retries, 30-second test timeout, 10-second action timeout, 15-second navigation timeout, trace retained on failure, screenshot only on failure, JSON reporter to `artifacts/results.json`.
- The standalone Playwright test is not part of `npm test`; the worker embeds a separate smoke implementation. This duplicates intent in two places. `test/worker-browser.test.js` is part of `npm test` only when `WORKER_BROWSER_TEST=1`, and CI enables it in the browser job.

### 5.9 Deployment assets

#### Dockerfiles

- API: `node:22-bookworm-slim` (Debian/glibc; Alpine/musl cannot load Temporal's native core bridge), production dependency install from lockfile, `src`, `public`, `scripts`, and `db` copies, `NODE_ENV=development`, port 4000. The image sets its default user to UID/GID 1001, and `/state` and `/artifacts` are created and owned by 1001 so the empty Compose named volumes inherit ownership shared with the worker. The one-shot migration/role setup service also runs as that default user; a smoke run with the image default confirmed UID 1001 can write `/state`. The Debian base was verified in the 2026-11-08 full Temporal Compose drill, including migrations, app-role setup, and artifact download.
- Worker: `mcr.microsoft.com/playwright:v1.56.1-noble`, production dependency install, only `src/worker.js`, `src/capacity.js`, `src/log.js`, and `src/redact.js` copied, non-root `pwuser` (UID 1001), port 4100. `/artifacts` is created and owned by `pwuser`, matching the API UID so the API's read-only mount can traverse run directories.
- Neither image is pinned by digest. The workflow generates a dependency SBOM, but there is no image SBOM, image vulnerability scan, signature, or provenance attestation.

#### Compose hardening present

- API published only on `127.0.0.1:${API_PORT:-4000}`; `API_PORT` was set to `14000` for the local drill.
- The API joins the internal `control` and `fleet` networks plus a non-internal `edge` network used only for the loopback-published port. PostgreSQL stays on `control`; the worker stays on `fleet` and `sut`, so it cannot resolve or reach the database service.
- PostgreSQL and worker have no host-published ports.
- API and worker use read-only root filesystems.
- `cap_drop: [ALL]`, `no-new-privileges:true`.
- API tmpfs `/tmp` 16m, noexec/nosuid.
- Worker tmpfs `/tmp` 256m and `/home/pwuser` 64m; `shm_size: 2gb`; `user: pwuser`; `AGN_CHROMIUM_SANDBOX=true`; `cap_add: [SYS_CHROOT]` alongside `cap_drop: [ALL]`; `seccomp=./infra/security/playwright-seccomp.json` attached. A smoke run under that profile passed locally and in CI `compose-runtime-smoke` on 2026-12-25.
- Fixture isolated on `sut` network, read-only, capability drop.
- Artifact volume read-only in API, read-write in worker.
- API and worker run as the same non-root UID/GID 1001, so the API can traverse worker-created `0700` run directories without loosening their mode.
- PostgreSQL healthcheck gates the one-shot `migrate` service; the API starts only after migrations and app-role setup complete.
- The API has an authenticated `/health` healthcheck (`interval 10s`, `start_period 20s`); `migrate`, `fixture`, and `worker` additionally have health gates or checks.
- Optional `backup` profile service (`postgres:17-alpine`) writes `agnos-<UTC>.dump` files with `pg_dump --format=custom` to the `pg_backups` volume every `BACKUP_INTERVAL_SECONDS` (default 21600, clamped to at least 10), sets mode `0600`, removes zero-byte dumps, prunes to `BACKUP_RETENTION` (default 7), logs one line per attempt, and stops cleanly on SIGTERM. It runs read-only with capability drop and resource limits.
- `migrate` applies schema and creates `agnos_app`; the API connects as that non-superuser role.
- The API environment is an explicit allowlist; unlike the earlier `env_file` wiring, it does not receive `POSTGRES_PASSWORD`, `ADMIN_DATABASE_URL`, or other admin credentials.
- Optional `temporal` and `temporal-ui` services are behind the `temporal` profile. Temporal gRPC (7233) is exposed only on the internal `control` network, not host-published. The UI is loopback-published on `127.0.0.1:${TEMPORAL_UI_PORT:-8233}` and joins `control` plus `edge`. The default API keeps the PostgreSQL dispatcher because `RUN_ORCHESTRATOR` resolves empty.

#### Compose gaps

- The PostgreSQL bootstrap superuser still exists and owns the schema; only the `migrate` service uses it.
- CPU, memory, and PID limits are declared for the API, PostgreSQL, and worker services; the worker has a healthcheck against its authenticated `/health`, the fixture has an HTTP healthcheck, and the worker waits for the fixture to report healthy before starting. The worker also runs with an init process so orphaned Chromium children are reaped instead of accumulating under PID 1. The stack was booted on 2026-11-04, but the limits were not load-tested and the values remain local defaults rather than measured sizing. The shared UID 1001 and image-level `/state` and `/artifacts` ownership were verified: the worker wrote artifacts, the API downloaded them, and an API restart restored the run. A rebuild with the API image now defaulting to UID 1001 re-verified `migrate` (exit 0), both service user IDs, a passing smoke run, and an authenticated artifact download; a subsequent boot with the fixture gate and worker init process also produced a passing run and `200` artifact download, with `HostConfig.Init=true` and fixture health `healthy`.
- No mount or secret-delivery path for `GITHUB_APP_PRIVATE_KEY_FILE`; GitHub App status reporting is not usable in Compose without editing the service mounts.
- The API has egress through the non-internal `edge` network, but the worker remains on internal `fleet`/`sut` networks and cannot reach PostgreSQL. There is still no `GITHUB_APP_PRIVATE_KEY_FILE` mount, so GitHub App status reporting is not usable in Compose without editing the service mounts.
- No TLS, reverse proxy, or WAF. Run creation, signed webhook delivery, and costly authenticated routes use process-local fixed-window limits by default, or optional shared Valkey sliding-window/token-bucket limits when `VALKEY_URL` is set; with `VALKEY_URL`, startup or request-time limiter failure fails closed, and per-tenant/per-installation keys are supported. `TRUST_PROXY=1` trusts the first `X-Forwarded-For` hop only for a trusted proxy that overwrites it. Health, run listing/lookup, static assets, and unauthenticated requests are exempt; active-run concurrency remains process-local.
- A scheduled local backup exists (`--profile backup`), but dumps stay on a local named volume: no off-host copy, encryption, PITR, backup-age alerting, or restore automation. The separately run `npm run db:backup`/`db:restore` helpers were exercised against disposable local PostgreSQL 17.11 clusters on 2026-11-02 and 2026-11-03, and the scheduled service was verified against the Compose stack on 2026-11-08, but no restore from a scheduled dump was executed.
- No logging/metrics stack.
- Mutable base image tags.
- Compose config validates offline for the default, `temporal`, and `backup` profiles. The full non-Temporal stack booted locally on 2026-11-04, and the full `temporal` profile (API, worker, fixture, PostgreSQL, Temporal, Temporal UI) booted on 2026-11-08 with a passing run through Temporal. The hardened worker under the seccomp profile completed a smoke run locally and in CI `compose-runtime-smoke` on 2026-12-25. Image scanning/signing, load testing, egress probes, and a managed deployment were not performed.
- The API still refuses `NODE_ENV=production`; Compose deliberately uses `development`.

#### CI workflow

`.github/workflows/ci.yml` defines eight jobs, each with a `timeout-minutes` bound; the workflow triggers on pushes to `main` and `phase-0-baseline` and on pull requests:

- **unit** — Node 22, `npm ci`, `npm audit --audit-level=high`, `npm test`, CycloneDX SBOM upload.
- **postgres** — `postgres:17-alpine` service, `TEST_DATABASE_URL` as the service superuser, `npm test` so the checked-in RLS role, tenant, and end-to-end assertions execute.
- **browser** — install Chromium, clear Ubuntu 24.04's `kernel.apparmor_restrict_unprivileged_userns` restriction for the Chromium sandbox, run `npm test` with `WORKER_BROWSER_TEST=1`, start the fixture, run the standalone Playwright suite, upload `artifacts/` and `test-results/`.
- **compose-config** — create throwaway `.env` values and run `docker compose config --quiet`, then the same for the `temporal` and `backup` profiles.
- **compose-runtime-smoke** — clear Ubuntu 24.04's userns restriction, boot the default Compose stack with throwaway values, wait for API health, create and poll a `smoke` run to `passed`, and assert `result.json` includes `status: passed`.
- **temporal** — `postgres:17-alpine` and `temporalio/auto-setup:1.25.2` services, wait for the Temporal `default` namespace, and run `node --test test/temporal.test.js` against `TEMPORAL_ADDRESS`.
- **docker-build** — build `Dockerfile.api` and `Dockerfile.worker`.
- **image-scan** — depends on `docker-build`, rebuilds both images, and runs an advisory `aquasec/trivy:0.58.1` HIGH/CRITICAL scan (`--ignore-unfixed`, `--exit-code 0`) with reports uploaded as an artifact. Findings do not fail the job until a baseline is accepted.

The repository has a private GitHub remote (`tarunteju2/agn-1`), and the workflow triggers on pushes to `main` and `phase-0-baseline` plus pull requests. Remote run `42519700839` completed all seven jobs that existed on 2026-11-08; after adding `compose-runtime-smoke`, run `51708492144` (PR) and `51708482412` (push) passed all eight jobs on 2026-12-25. Every job pins `ubuntu-24.04`; the `browser` and `compose-runtime-smoke` jobs run `sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` on Ubuntu 24.04 so Chromium's user-namespace sandbox works. It does not sign images or run the full `temporal` profile stack.

### 5.10 Frontend (`public/`)

The frontend is a React application bundled by esbuild into `public/client.js`, with compiled Tailwind utilities in `public/tailwind.generated.css`. Shells (`public/index.html`, `public/login.html`, `public/console.html`) stay static HTML; `frontend/main.jsx` mounts the React console and preserves landing/login static behavior, while `public/app.js` and `public/session.js` are bundled into `client.js` at build time. There is no external font, remote image, CDN, or analytics. The visual system is a dark Creative Studio treatment derived from the supplied Hirael Creative Studio reference: near-black cinematic canvas, warm tan radial glows, cream ink, film grain, an oversized sans wordmark with asterisk, serif italic display accents, cream pill actions, a rounded hero stage, and a giant footer monogram. Theme rules live in `theme.css`, loaded after the base `styles.css`. Display and body fonts resolve through local system stacks (Avenir Next/Segoe UI and Didot/Georgia fallbacks), so no font file is fetched. All decoration is local CSS or inline SVG.

| File | Purpose |
|---|---|
| `public/index.html` | Landing page: hero transcript, loop, evidence cards, present capabilities, system boundary, console CTA, signed-in/sign-out header state |
| `public/login.html` | API-token login form with show/hide, validation errors, busy state, and session-only storage |
| `public/console.html` | Authenticated console shell: sign-in gate, launch panel, current-run detail with cancel action, artifact list, run history |
| `public/styles.css` | Base responsive layout and component system: grids, panels, forms, focus states, reduced-motion handling, forced-colors adjustments |
| `public/theme.css` | Creative Studio theme layer: dark palette, cinematic hero, grain and radial light, typography, cream actions, themed login/console/footer |
| `public/session.js` | Session-storage token helpers and authenticated fetch wrapper (bundled into `client.js`) |
| `public/app.js` | Landing session state and login validation behavior (bundled into `client.js`) |
| `frontend/main.jsx` | Page router: mounts the React console and preserves landing/login static behavior |
| `frontend/console.jsx` | Console React app: launch, cancellation, status polling, history, artifacts, audit, dead letters, sign-out |
| `components/ui/liquid-text.tsx` | Canvas-driven LiquidText footer wordmark with static fallback and reduced-motion handling |
| `public/client.js` | esbuild production bundle of the React frontend (generated, not hand-edited) |
| `public/tailwind.generated.css` | Tailwind-compiled utility CSS (generated, not hand-edited) |

The API serves exactly `/`, `/login`, `/console`, `/styles.css`, `/theme.css`, `/client.js`, and `/tailwind.generated.css` from the public allowlist. The HTML references no inline script or style, so the strict CSP applies without nonces or unsafe directives; module imports and all assets stay same-origin. Each page uses a data-URI SVG favicon and makes no third-party request.

#### Login and session behavior

- The landing page reads `sessionStorage["agnos.apiToken"]` only to choose the header state. It never displays the token. Sign out removes the key.
- Login submits `GET /health` with `Authorization: Bearer <token>`.
- `200`: save the token to `sessionStorage`, clear the input, redirect to `next` only when it is the allowlisted `/console`, otherwise `/`.
- `401`: show `Invalid API token.`
- Network or other failure: show `Cannot reach the API.`
- The submit control is disabled while checking; errors use `role="alert"`; progress uses `aria-live="polite"`; focus returns to the token field after failure.
- The token is never placed in the URL, `localStorage`, console output, or DOM text.

#### Console behavior

- Without a session key, `/console` shows an authentication gate linking to `/login?next=/console`; no API call is made.
- With a key, the console calls `GET /health`. A `401` clears the key and returns to the gate; a `503` shows a degraded-store notice; a network failure keeps the shell visible with an offline notice and a Refresh action.
- Launch sends `POST /runs` with `{"suite":"smoke"}` plus an optional bounded inert `conversationContext` string (trimmed, control-char filtered, 8,000-character cap) and displays the returned run while polling `GET /runs/<id>` every 1.2 seconds until `passed`, `failed`, `interrupted`, or `canceled`.
- An active run shows a Cancel action that sends `POST /runs/<id>/cancel`. A queued run returns `canceled` immediately; a running run returns `cancelRequestedAt` and the button changes to a disabled `Canceling…` state until polling observes the terminal status. A `409` means the run already finished and refreshes the current view.
- On load and after completion, `GET /runs` populates the newest-first history and auto-selects the latest run when none is open.
- Artifact downloads use `fetch` with the bearer header, then a temporary object URL; the token is never appended to a download URL.
- All dynamic run text is inserted with `textContent`/DOM construction, not HTML parsing.
- The console is a single-operator run view, not the planned multi-tenant dashboard: no pagination beyond the API's last-100 list, filters, or live streaming.

#### Frontend limits

- There is no account system. Login verifies one deployment-wide API token.
- The landing and login header state reflects key presence, not live token validity; only the console revalidates with `GET /health`.
- `sessionStorage` is readable by same-origin JavaScript. A same-origin XSS would expose the token; the CSP and absence of third-party scripts reduce the attack surface but do not eliminate it.
- Browser behavior is exercised by automated Playwright tests: `npm run test:console` covers auth, polling, launch/cancel, evidence/artifacts, CSP, and narrow-viewport layout; `npm run test:footer` covers LiquidText footer mounting. A full login → launch → poll → artifact download flow was also exercised manually against a live token; the cancellation control was verified with a mock-backed Playwright check.

---

## 6. Run data model and lifecycle

### 6.1 Public run shape

```json
{
  "id": "uuid",
  "suite": "smoke",
  "status": "queued|running|passed|failed|interrupted|canceled",
  "createdAt": "ISO-8601",
  "startedAt": "ISO-8601",
  "finishedAt": "ISO-8601",
  "result": { "status": "passed", "suite": "smoke", "title": "…", "durationMs": 0 },
  "error": "string",
  "trigger": "api|github",
  "repository": "owner/repo",
  "pullNumber": 1,
  "headSha": "40-hex",
  "artifacts": ["result.json", "trace.zip"]
}
```

Optional fields are omitted when absent. Internal fields (`delivery`, `event`, `action`, `installationId`, `tenant`) are not exposed.

### 6.2 State machine

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: worker dispatch / lease claim
  running --> queued: retryable failure / expired lease
  running --> passed: smoke passes
  running --> failed: deterministic smoke failure / exhausted retries / non-retryable worker error
  running --> interrupted: retry limit reached after lease recovery
  running --> canceled: cancellation request observed / canceled lease recovery
  queued --> interrupted: retry limit reached
  queued --> canceled: cancellation request
  passed --> [*]
  failed --> [*]
  interrupted --> [*]
  canceled --> [*]
```

There is no `retrying` or `quarantined` state. There is no transition from `interrupted` back to `queued`. PostgreSQL dispatch uses `attempts` and `next_attempt_at` to bound and delay retries and `cancel_requested_at` to force cancellation; JSONL mode retries transient failures in-process and marks a running run interrupted on API restart unless cancellation was requested.

### 6.3 Identity and idempotency

- `Run.id`: UUID v4 generated by the API.
- GitHub `delivery`: dedupe key; unique per tenant in PostgreSQL.
- `idempotency_key`: column exists, not populated or indexed.
- No API idempotency header support.
- No run-scoped environment lease in runtime behavior. `workflow_id` is populated only in Temporal mode, where it equals the run ID.
- Tenant membership is static configuration: `API_TOKENS` selects tenant context, but no tenant lifecycle or per-tenant policy administration is available.

---

## 7. End-to-end flows

### 7.1 API-triggered run

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant S as Store
  participant W as Worker
  participant B as Browser
  C->>A: POST /runs {"suite":"smoke"}
  A->>S: persist queued
  A-->>C: 202 public run
  A->>S: persist running
  A->>W: POST /execute/smoke {runId}
  W->>B: launch Chromium, trace, goto target
  B-->>W: title / error
  W->>W: write result.json, trace.zip, optional failure.png
  W-->>A: {status, artifacts}
  A->>S: persist terminal
  C->>A: GET /runs/:id or artifact URL
```

### 7.2 GitHub-triggered run

1. GitHub sends a signed `pull_request` webhook.
2. API verifies raw-body HMAC and delivery ID.
3. API filters event/action and validates repository, PR number, head SHA, and optional installation.
4. API deduplicates by delivery and creates a GitHub-triggered run.
5. Execution proceeds as above.
6. If App config is present, API fetches/caches an installation token and posts a final commit status to the head SHA.

### 7.3 Failure path

- Navigation error, origin escape, missing title, or browser error → `failed`.
- Worker attempts full-page screenshot, always attempts trace stop, writes result.
- API records `error` truncated to 1,000 characters.
- GitHub status becomes `failure`.
- Artifacts may be partial; the run lists only files actually present.

### 7.4 Restart path

- API boots and restores runs.
- JSONL mode: persisted `queued` runs stay queued and requeue through the serialized queue; any `running` run becomes `interrupted` with `finishedAt` and is not resumed.
- PostgreSQL mode: queued and expired-lease running rows are claimed again by the dispatcher. A running row whose lease is still active waits until the lease expires. If attempts are exhausted, it becomes `interrupted`.
- Temporal mode: queued rows are started idempotently at boot, and the `TEMPORAL_RECOVERY_MS` interval requeues or starts recovered expired-lease rows. A running row whose lease is still active keeps waiting for its workflow.
- Terminal runs remain unchanged.
- Artifacts remain on disk and can still be downloaded if the run's artifact list was persisted.
- Terminal GitHub runs with no recorded final-status delivery are republished at boot and on the reconciliation interval, up to five attempts per run.

---

## 8. Security assessment

### 8.1 Implemented controls

| Control | Implementation | Confidence |
|---|---|---|
| API authentication | Exact `Bearer <token>` header, 32+ chars, SHA-256 digest compared in constant time, distinct from worker token | Verified by tests |
| Worker authentication | Independent bearer token, 32+ chars, exact header parse, SHA-256 digest compared in constant time | Verified by tests |
| Webhook authenticity | HMAC-SHA256 over raw body, strict header format, timing-safe compare | Verified by tests |
| Webhook body bound | 1 MiB | Inspected |
| API JSON body bound | 16 KiB | Verified by tests |
| Worker JSON body bound | 4 KiB | Inspected |
| Fixed suite | Only `smoke` accepted; extra fields rejected | Verified by tests |
| Fixed target | `SUT_BASE_URL` operator-controlled; worker rejects non-local HTTP hosts | Verified by tests |
| Browser origin block | Request listener aborts off-origin requests; post-navigation origin check | Verified natively for demo target |
| Artifact filename validation | Allowlist, `.`/`..` rejection, path containment, required real run directory via `lstat`, no-follow file opening, listed-only serving | Verified by tests |
| Artifact text redaction | `src/redact.js` removes authorization/Bearer values, URL userinfo, JWT shapes, and long hex/base64url runs from every free-text result field and the failure error before `result.json` is written; console/page errors capped; traces and screenshots are not redacted | Verified by unit and Chromium tests |
| Upload/URL injection avoidance | No arbitrary suite, command, URL, or repository input | Verified by tests |
| Response headers | No-store, nosniff, frame deny, referrer policy on JSON responses | Inspected |
| Container hardening | Non-root, read-only root, cap drop, no-new-privileges, tmpfs, internal networks | Config inspected; full stack booted 2026-11-04; limits not load-tested |
| Secret separation | API/worker/webhook secrets validated distinct | Verified by tests |
| Audit trail | Append-only `audit_events` with forced RLS, `INSERT`/`SELECT` app grants, request IDs, and minimal metadata; no tokens or artifact content; run creation and artifact download fail closed | Verified on PostgreSQL 17.11 and by unit tests |
| Backup file permissions | Dump file set to `0600` after a non-empty size check; failure to chmod removes the dump and fails the backup | Verified by tests |
| GitHub App errors | HTTP status only; no response body echoed | Verified by mock |
| GitHub App key handling | Private key file path, key loaded into memory; no logging observed | Inspected |

### 8.2 Residual risks

| ID | Severity | Risk | Current state | Required mitigation |
|---|---|---|---|---|
| S1 | Medium | RLS bypass by privileged connection | `agnos_app` is non-owner, `NOSUPERUSER`, `NOBYPASSRLS`, and DML-only; Compose API uses it; API startup rejects superuser, `BYPASSRLS`, table-owner, and privileged-member roles and verifies RLS, forced RLS, and the tenant policy on both tables. The RLS and role-safety tests passed on disposable PostgreSQL 17.11 clusters on 2026-11-02 and 2026-11-03; the CI job that would enforce them still has not run | Run the non-superuser RLS and role-safety tests in CI |
| S2 | High | Artifact data exposure | Traces/screenshots can contain page content, tokens, PII; result text fields are now redacted and capped, but `trace.zip` and screenshots are unredacted; local FS, no encryption | Extend redaction into trace capture where supported, encrypt, object storage, short retention, access audit |
| S3 | High | Static bearer tokens | Long-lived deployment tokens; no rotation/expiry/scopes | Short-lived tokens/workload identity, rotation, per-tenant scopes |
| S4 | High | Durable orchestration incomplete | PostgreSQL has leased claims, persisted attempts, bounded retries, lease heartbeats, cancellation, notification push with heartbeat fallback, expired-lease recovery, stale-completion/requeue fencing, idempotent completion, durable-mode reads, webhook delivery replay, and final-status notification for terminal recovered runs; JSONL remains in-process; cancellation cannot kill a wedged or non-cooperating worker; boot restores full history; boot reconciles unreported final GitHub statuses up to five attempts; boot and `ARTIFACT_RECONCILE_MS` intervals reconcile on-disk artifacts for terminal runs with an empty artifact list (local filesystem only, add-only), but PostgreSQL-only artifact reconciliation remains absent. An optional Temporal adapter provides one workflow per run with PostgreSQL as source of truth, a unit-tested `TEMPORAL_RECOVERY_MS` recovery loop, best-effort cancellation, automated mid-execution cancellation coverage, and a booted full `temporal` Compose profile; it is not the default, and cancellation remains cooperative | PostgreSQL-only artifact reconciliation and a production orchestration default outside the local reference stack |
| S5 | Low | Worker reachable beyond loopback when overridden | Default bind is now `127.0.0.1`; Compose sets `0.0.0.0`; static token only | Keep loopback in native mode; network policy for Compose/Kubernetes |
| S6 | Medium | Browser egress not network-enforced | Context route blocks cross-origin requests across pages, service workers are blocked, and WebSocket routes close before proxying; the opt-in Chromium test covers all three. DNS rebinding, browser internals, and non-browser traffic remain outside the browser-level guard | Network-layer allowlist/egress proxy, DNS pinning, hostile target tests |
| S7 | Medium | Static tenant lifecycle and policy | `API_TOKENS` binds principals to tenant stores and tests cover API isolation; membership provisioning/revocation and per-tenant policy management remain manual | Tenant lifecycle, auditable membership changes, and administrative policy controls |
| S8 | Medium | Artifact retention and disk exhaustion | Count-based, optional age-based, and optional byte-budget pruning; active runs are exempt and can exceed the budget temporarily; no disk-pressure guard or alert; the handler now answers a post-browser filesystem failure with `500` instead of an unhandled rejection | Object storage lifecycle, disk alerts, enforced worker disk quota |
| S9 | Medium | Incomplete rate limiting/concurrency quota | The worker bounds concurrent runs and waiting requests and rejects overflow with `429`; PostgreSQL dispatch bounds in-flight runs process-wide across tenant dispatchers with a shared concurrency gate; when every healthy worker is at capacity the dispatcher defers without consuming an attempt, but that deferral is polling-based and a permanently full fleet leaves runs queued indefinitely by design (JSONL mode has no defer and still exhausts attempts); run creation, webhook delivery, and costly authenticated routes use process-local fixed-window limits by default or optional shared Valkey sliding-window/token-bucket limits when `VALKEY_URL` is set (fail-closed 503 on limiter failure), while authenticated read routes such as run listing/lookup remain exempt, the JSONL queue is still serialized, the run Map and history are unbounded, and active-run concurrency remains process-local | Fleet-wide active-run quotas, live multi-replica validation, pagination |
| S10 | Medium | No TLS/ingress | Native API loopback only; Compose no TLS | TLS reverse proxy, WAF, request size/time limits |
| S11 | Medium | Limited audit/observability | A durable tenant-scoped audit table now records run lifecycle, artifact access, and status-report retries; authenticated process-local metrics, store-aware health, and `x-request-id` correlation exist. Structured JSON logs exist with secret redaction. Artifact-download and run-creation audit writes fail closed with `503`; cancellation and status-report audit writes remain best effort, so gaps are possible there. An accepted run-creation audit row can precede a failed persist. No audit retention/export/alerting, traces, log shipping/retention, persistent metrics, dashboards, alerts, or numeric SLOs | Durable fallback or fail-closed policy for the remaining audit actions, audit retention/export/alerts, log shipping, traces, SLO targets |
| S12 | Medium | Backup/restore immaturity | Versioned migrations with checksums and advisory lock; logical `pg_dump`/`pg_restore` helpers; and an optional scheduled `backup` Compose service writing `0600` custom-format dumps to a local named volume with retention and failure logging. Live backups and restores succeeded on 2026-11-02 and 2026-11-03, and the scheduled service was verified on 2026-11-08. There is still no encryption, off-host copy, PITR, down migration, backup-age alert, or restore-from-scheduled-dump drill | Encrypted off-host backups, PITR, restore drill including the scheduled path, migration rollback policy |
| S13 | Medium | Supply-chain exposure | Dependency SBOM and advisory Trivy image scan exist; image findings do not block CI, and images are not signed or provenance-attested | Digest pinning, blocking scan policy, signing, provenance |
| S14 | Low | GitHub status best effort | Pending/final statuses, ordered per-run updates, bounded retry for rate limits/5xx, boot/interval reconciliation, persisted last error, dead-letter marking after five attempts, and authenticated list/retry endpoints; no alert on new dead letters; live App unvalidated | Alerting, live App validation |
| S15 | Low | Artifact symlink traversal | Lexical containment plus no-follow file opening, so a symlink or a swap between check and read cannot escape the run directory; the worker still controls writes inside the artifact volume | Isolated artifact volume, adapter-level object-store policy |
| S16 | Low | Private key file permissions unchecked | Key path read at startup; no mode check | Enforce 0600/owner, secret manager/KMS |
| S17 | Low | Post-browser filesystem errors | Handler returns `500`/destroys the socket through the server-level catch; admission is released, but partial artifacts may remain | Classify storage failures explicitly and retry or clean partial artifacts |

### 8.3 Trust boundaries

- **GitHub → API:** untrusted network payload until HMAC verification; payload remains untrusted after verification for parsing and field validation.
- **Client → API:** authenticated but still untrusted input; strict schema.
- **API → worker:** trusted service call with separate secret; worker does not accept arbitrary targets.
- **Worker → SUT:** browser process treats page content as untrusted; browser-level origin, service-worker, and WebSocket controls are the only egress controls.
- **Worker → artifacts → API:** artifacts are untrusted/sensitive data; API serves only listed names with attachment semantics.
- **API → GitHub:** outbound authenticated call with App-derived installation token; response body not surfaced on error.
- **API → PostgreSQL:** tenant context set per transaction; API uses the non-superuser `agnos_app` role, rejects privileged or owner roles at startup, and verifies RLS metadata; the app password is embedded in `DATABASE_URL`, while admin credentials are limited to the migration service.
- **API → Temporal:** optional service call to the configured frontend in Temporal mode; workflows and activities carry only run IDs and use PostgreSQL for state. Temporal is trusted infrastructure and has no tenant authentication of its own.

---

## 9. Verification and test inventory

### 9.1 Automated tests

The per-file table below records the 2026-11-08 baseline and is not an exhaustive current file list. On 2026-12-25 the full local matrix is 247 tests: with disposable PostgreSQL, 235 passed / 0 failed / 12 skipped; default without external services, 211 passed / 0 failed / 36 skipped. New Phase 1 test files cover principal lookup, tenant registry, GitHub installations, the shared rate limiter, worker launch boundaries, dispatcher/heartbeat fencing, artifact quota, header redaction, audit dependencies, and Dockerfile checks.

| File | Tests | Coverage |
|---|---:|---|
| `test/server.test.js` | 55 | Token validation and production-mode startup rejection, exact `Bearer <token>` enforcement, auth, worker-fleet URL parsing and duplicate collapsing, store-aware health and degraded health, Prometheus metrics including durable queue and GitHub status-report gauges, cancellation-listener gauges, queue-stat failure, and terminal completion accounting for the durable dispatcher, GitHub status reconciliation success/failure tracking, dead-letter listing and operator retry, audit writes for run creation/cancellation/artifact access, fail-closed run-creation audits for API and webhook, authenticated audit-event listing and its empty JSONL-mode fallback, boot and periodic artifact reconciliation from disk, symlinked-run-directory artifact rejection with `run_dir_unsafe`, input bounds, suite restriction, persistence, executor failure, transient retry and attempt limit, worker `429` capacity classification and `5xx` retry classification, queued and running cancellation including abort signal and queued-cancellation completion hooks, non-durable pump cancellation re-check between persist and execute, durable store list/get/cancel delegation, serialized dispatch, queued-run resume, webhook signature/filtering/dedupe/installation/cross-process insert race, pending notification for GitHub runs only, artifact auth/path rules, restore semantics, unknown and malformed IDs without store lookup, webhook rejection of traversing repository names, public static assets |
| `test/dispatcher.test.js` | 11 | Transient retry and completion, lost completion acknowledgement recovery, capacity deferral without an attempt or terminal hook including zero-retry-base busy-loop prevention, retry exhaustion, expired-lease recovery, heartbeat-driven cancellation including cross-process abort callback, no retry after cancellation, heartbeat result preservation, concurrency-bound validation, and parallel execution with slot refill |
| `test/capacity.test.js` | 4 | Admission-gate configuration bounds, concurrent admission and FIFO queueing, idempotent slot release, overflow rejection, and abort-while-queued removal |
| `test/worker-pool.test.js` | 5 | Fleet URL/token/interval validation; least-loaded selection with in-flight reservations and idempotent release; unhealthy-worker exclusion and all-down fallback; full-worker avoidance; null pick with zero reservations when every healthy worker is at capacity |
| `test/log.test.js` | 4 | JSON envelope and reserved metadata; secret, bearer, sensitive-key, and Error redaction; cycle, depth, date, and length handling |
| `test/github.test.js` | 6 | JWT signature/claims, installation-token cache, pending/final and duration status bodies, rate-limited/transient retry, input validation including traversal-shaped repository names, error-body hygiene, insecure API base/key validation |
| `test/postgres-store.test.js` | 3 | Config validation (always); persistence/update/tenant isolation/delivery uniqueness/schema RLS metadata/listRuns/findByDelivery/claim/claimRun/attachWorkflow/heartbeat/cancel notification/requeue/complete/idempotent completion/stale-claim fencing/lease recovery/status-report tracking/dead-letter transition and retry; privileged-role rejection, non-superuser app-role attributes/grants, RLS isolation, and cross-tenant insert rejection (both when `TEST_DATABASE_URL` set) |
| `test/migrations.test.js` | 1 | Checksum recording, applied-file skip, and drift rejection with a fake client |
| `test/db-role.test.js` | 1 | App-role name and password validation |
| `test/worker.test.js` | 4 | Worker bearer/fixed route/invalid run ID; authenticated capacity health and Prometheus metrics; invalid concurrency, artifact-quota, retention, and browser-timeout startup rejection; non-local and credential-bearing SUT rejection |
| `test/worker-browser.test.js` | 7 | Opt-in Chromium smoke through the worker; service worker, WebSocket, and cross-origin request blocked; trace/result artifacts; deterministic `finalUrl`/`httpStatus`/`readyState` evidence; uncaught page error fails the run and its bearer token is redacted from the response and `result.json`; console errors recorded without failing the run; a pre-existing same-run artifact directory is replaced; age retention evaluated at prune time; size-quota directory pruning; parallel admission with two concurrent runs and `429` overflow; same-run duplicate requests serialized; bounded per-run lock waiters with `429` overflow |
| `test/redact.test.js` | 8 | Authorization/Bearer/userinfo/JWT/long-hex/long-base64url redaction, benign text preservation including deliberate 40-hex redaction, truncation suffix, and non-string coercion |
| `test/backup.test.js` | 7 | Backup URL/retention validation; `PG*` environment decoding; fake `pg_dump` success and size check; partial-file cleanup on failure; empty-output rejection; `0600` dump-file permissions; prune retention and unrelated-file handling |
| `test/restore.test.js` | 4 | Restore URL/file/confirmation validation; missing and empty-file rejection before spawn; fake `pg_restore` safe arguments and environment-only credentials; failure exit reporting |
| `test/e2e-postgres.test.js` | 4 | Opt-in API plus real PostgreSQL dispatcher: accepted run completes once and is visible through read/list endpoints; `RetryableError` requeues once and passes on attempt 2; `CapacityError` defers through SQL with `attempts=0` and no `requeue`; queued cancellation before the dispatcher starts never executes |
| `test/temporal-recovery.test.js` | 8 | Expired-lease recovery loop: recovered queued run is stored and started, recovered terminal run goes to the completion hook, one pass runs immediately, store rejections are logged without stopping later passes, overlapping passes do not run concurrently, `stop()` clears the interval, missing store method is a no-op, and input validation |
| `test/temporal.test.js` | 5 | Opt-in live Temporal: passing run completes `passed` with one claim and one completion; `RetryableError` requeues once then passes; `CapacityError` defers without consuming an attempt; mid-execution cancellation aborts the attempt and finalizes `canceled`; pre-attempt cancellation ends `canceled` without executing |
| **Total** | **137** | **119 pass + 18 skip in the default suite (2026-11-08); 126 pass + 11 skip with `WORKER_BROWSER_TEST=1` (2026-11-08); 125 pass + 12 skip with `TEST_DATABASE_URL` (2026-11-08); 137 pass + 0 skip with `TEST_DATABASE_URL`, `TEMPORAL_ADDRESS`, and `WORKER_BROWSER_TEST=1` (2026-11-08)** |

### 9.2 What is not covered by automated tests

- Real Chromium execution beyond the same-run duplicate serialization regression in the default `npm test`: the hardened, age-retention, parallel-admission, and lock-waiter tests require `WORKER_BROWSER_TEST=1`, and the default regression needs an installed Chromium.
- Temporal cancellation races under adversarial timing; the recovery loop is unit-tested (`test/temporal-recovery.test.js`), and the live tests cover pass, retry, capacity deferral, mid-execution cancellation, and pre-attempt cancellation, but no test injects scheduler or network timing faults.
- Frontend browser flow in the automated test suite; it was exercised with Playwright manually and, for the audit and dead-letter panels, against a synthetic API on 2026-11-05. No committed browser spec covers the console; the verification script was temporary.
- Real GitHub API calls and live GitHub App installation.
- Image scanning, image signing, load testing, and a managed deployment. The full non-Temporal stack was booted on 2026-11-04, and the full `temporal` profile was booted end-to-end on 2026-11-08.
- Persistent CI execution: remote GitHub Actions run `42519700839` at commit `40526c2` completed all seven jobs successfully on 2026-11-08 after the browser job's Ubuntu 26.04 incompatibility was fixed by pinning `ubuntu-24.04`. Local execution of the same commands, the docker builds, and the full `temporal`-profile Compose boot also passed.
- A real multi-process webhook dedupe race or live cross-process cancellation notification between two API processes; the store-level notification assertion used two `LISTEN` connections in one process, not two API processes.
- A deliberately timed artifact symlink swap between the no-follow open and the read; the static symlink case is tested, and the no-follow open closes the race, but no adversarial scheduler test exercises the window.
- Overlapping execution of the same run across worker processes or worker restarts after the API's `EXECUTE_TIMEOUT_MS` worker timeout. Within one worker process, duplicate requests for the same run ID serialize on an in-process lock, so they cannot write the same artifact directory concurrently, and active run IDs are refcounted so pruning will not delete a directory still in use. Separate workers do not coordinate, and completion fencing keeps only the current attempt's database result.
- API/webhook rate limiting, load, and concurrency quotas. Shared Valkey limiter behavior is unit-tested with fakes/injected clients and fail-closed startup/request tests; no live Valkey server, real multi-replica cutoff, or load test was run. Run concurrency is unit-tested against a fake store and worker admission against real Chromium, but neither has been load-tested.
- Capacity-aware routing against two or more live worker processes; selection, reservation, unhealthy exclusion, all-down fallback, and all-full `null` pick are unit-tested with fake health responses, while end-to-end dispatch exercises a single worker. Capacity deferral is unit-tested, its PostgreSQL `defer()` fencing is integration-tested, and a live API drill with one fake worker reporting full exercised deferral and polling recovery; a multi-worker fleet at capacity was not exercised.
- Compose CPU, memory, and PID limits, the worker healthcheck, the fixture healthcheck and worker start gate, and the worker init process; the stack was booted on 2026-11-04, but limits were not load-tested.
- Disk-full, permission, and database-outage endurance; health degradation is unit-tested, but recovery under sustained failure is not.
- Network-layer egress, DNS rebinding, and browser-internal traffic; service-worker and WebSocket controls are browser-level and covered by the opt-in worker test.
- Artifact content redaction/scanning and encryption; audit-event retention, export, tamper evidence, and alerting.
- Log shipping, retention, querying, and alerting; a redaction bypass via a secret not present in the configured secret list.
- Live webhook delivery from GitHub and any live GitHub App installation or lifecycle path.
- Scheduled, encrypted, or off-host backups, PITR, backup monitoring, and restore drills from those copies. One ad hoc logical backup and restores into the same local PostgreSQL instance were executed; they do not prove recoverability of a managed deployment or an off-host copy.
- Browser behavior beyond the CI browser job's single run (the suite is green remotely; no cross-browser or repeated-run flake measurement exists).

### 9.3 Manual evidence

- Phase 1 local verification (2026-12-25): persisted principal lookup/tenant registry wiring, webhook numeric binding resolution and lifecycle cancellation/secret rotation, optional shared limiter startup/model/failure-closed behavior, per-tenant/per-installation key overrides, and Compose worker hardening were covered by automated tests; `npm run typecheck` passed. This is local evidence only and does not close staging gates.
- Pass run: `passed`, artifacts `result.json` and `trace.zip`; trace ZIP magic `PK`; sample trace 2,721 bytes.
- Hardened worker browser test: passed against a local fixture; trace/result produced; a second-origin request and service-worker script were never fetched; WebSocket upgrade count stayed zero; a stale run directory older than the retention cutoff was removed and a recent directory over the `ARTIFACT_MAX_BYTES` budget was removed.
- Worker capacity browser test (2026-11-02): two concurrent runs executed through one Chromium process at `WORKER_MAX_CONCURRENCY=2`; authenticated `/health` reported `active=2, queued=0`; a third request received `429` with `retry-after: 1`; both admitted runs returned `passed` and their artifact directories remained.
- Worker same-run serialization test (2026-11-03): two concurrent `POST /execute/smoke` requests with the same run ID at `WORKER_MAX_CONCURRENCY=2`; both returned `passed`, the fixture observed a maximum of one request in flight, and the artifact directory held exactly one directory for that run ID.
- Worker stale-artifact replacement test (2026-11-04): a `failure.png` was written into the run's artifact directory before the worker executed that same run ID; the successful run returned only `result.json` and `trace.zip`, and the stale file was gone, so evidence from an earlier attempt cannot be reported for a later one.
- Route and configuration validation (2026-11-04): a 36-character non-UUID run ID returned `404` on the run-read, cancel, artifact, and status-report-retry routes without calling the store; duplicate `WORKER_URLS` entries collapsed to one endpoint after normalization; `ARTIFACT_RETENTION_RUNS` values of `0`, `1.5`, and `abc` now reject startup instead of being silently coerced; a log field named `x-api-key` was redacted; and webhook or GitHub-client repository names of `../..`, `acme/..`, or `./app` are rejected before any URL is built.
- API image user (2026-11-04): rebuilt `Dockerfile.api` reports UID 1001 by default and successfully created and removed a file in `/state`, which was previously writable only because Compose overrode the image user.
- Dependency and SBOM checks (2026-11-04): `npm audit` (all dependencies, including the Playwright dev dependency) reported zero vulnerabilities, and `npm sbom --sbom-format=cyclonedx` produced a valid CycloneDX 1.5 document. The CI unit job runs `npm audit --audit-level=high`, and the full workflow executed remotely on 2026-11-08 with all seven jobs green.
- Live capacity-deferral drill (2026-11-04): a disposable PostgreSQL 17.11 cluster, the API running as `agnos_app`, and a fake worker whose authenticated `/health` reported `active=1, maxConcurrency=1`. A submitted run stayed `queued` with `attempts=0` and `next_attempt_at` set, and the fake worker received zero execute calls. After the health response switched to free capacity, the dispatcher retried the same run, the fake worker executed it once, and the run completed `passed` with `attempts=1`. The drill process and cluster were stopped and removed.
- PostgreSQL integration run (2026-11-02, 2026-11-03, and re-executed 2026-11-04): disposable PostgreSQL 17.11 cluster; the 2026-11-04 run additionally verified capacity `defer()`: the deferred row returned to `queued` with `attempts` 0, the next claim retained attempt 1, and a defer with the stale first claim returned false; migrations 001–007 applied; tenant isolation, claim/heartbeat/requeue/complete fencing, idempotent completion, lease recovery, status-report tracking, cancellation `LISTEN`/`NOTIFY` scoping, temporary non-superuser role attributes/grants, RLS read/write isolation, and unscoped-session zero-row visibility passed. The 2026-11-02 run failed first on a `jsonb` cast for a null completion result; `complete()` now casts `$6::jsonb`.
- Durable-mode metrics (2026-11-03): a local API connected as `agnos_app` to a disposable PostgreSQL 17.11 cluster; a run that failed after an unreachable worker produced `agnos_runs_completed_total{status="failed"} 1` and `agnos_run_duration_seconds_count 1`; a queued run canceled while another run held the only dispatch slot returned `canceled` with `cancelRequestedAt` and produced `agnos_runs_completed_total{status="canceled"} 1`.
- Fixture binding (2026-11-03): `FIXTURE_HOST=0.0.0.0` started the fixture on `0.0.0.0` and served the page over `127.0.0.1`; the native default remains loopback. Compose fixture wiring was updated to use this variable; the Compose stack was booted on 2026-11-04 and the worker completed a smoke run against `fixture:4173`.
- Database scripts (2026-11-02 and 2026-11-03): `db:init` applied all six migrations to fresh databases; `db:role` created `agnos_app` with `rolsuper=f`, `rolbypassrls=f`, `rolinherit=f`, zero memberships, `INSERT`/`SELECT`/`UPDATE` on `runs`, and `INSERT`/`SELECT` on `audit_events`.
- Backup/restore drill (2026-11-02 and 2026-11-03): `pg_dump --format=custom` produced an 8,294-byte dump on 2026-11-02 and a 12,959-byte dump on 2026-11-03; `pg_restore --clean --if-exists --single-transaction` restored run rows, six `schema_migrations` rows, and forced RLS into a scratch database. A second restore over the populated target succeeded. Retention=1 left one dump. The first drill failed because `pg_restore` needs an explicit `--dbname`; the helper now passes the database name with credentials still only in `PG*` environment. The single-transaction flag was verified by a live restore drill on a disposable cluster; rollback on an injected mid-restore failure was not tested.
- Artifact reconciliation unit test: a terminal run with an empty artifact list and on-disk `result.json`/`trace.zip` is updated and persisted; running, already-listed, missing-directory, symlinked, and nested entries are unchanged. The periodic reconciler picks up a terminal run created after startup, and `stop()` prevents further ticks.
- Retry path: an unreachable worker produced persisted transitions queued → running (attempt 1) → queued (`nextAttemptAt`) → running (attempt 2) → failed, with the bounded error retained.
- Dispatch unit tests: transient failure then success, retry exhaustion, and expired-lease recovery through the dispatcher interface.
- Native worker restart: listener bound to `127.0.0.1:4100`, not `0.0.0.0`; an API smoke run completed `passed` with `result.json` and `trace.zip`.
- Failure run: target page title whitespace-only; `failed`; artifacts `failure.png`, `result.json`, `trace.zip`; PNG magic valid; sample screenshot 4,253 bytes; trace 4,045 bytes.
- Cancellation abort run: isolated API, worker, and deliberately stalled local fixture; cancel returned `202`, final run was `canceled`, and the worker written result document was `{"status":"canceled","error":"Canceled"}`. This verifies local request abort and worker browser close on disconnect; it does not cover a wedged or foreign worker process.
- PostgreSQL E2E: run persisted, API restarted, run restored as `passed`, artifact still downloadable.
- Frontend E2E on the native API: `/`, `/login`, and `/console` returned 200 with CSP; layouts from 320px through 1920px had no horizontal overflow; invalid token returned the inline 401 error; valid token stored in `sessionStorage`, redirected to `/console`, and sign-out cleared it; the console passed 20 checks covering gate, login redirect, API health, auto-select, launch, polling to `passed`, artifact listing, download, token-absence checks, and sign-out; no unexpected page-load console errors. A rendered-contrast pass over landing, login, console gate, and console app found no text below its WCAG AA threshold; the skip link is off-screen until focused. The Creative Studio theme layer was rechecked across the same four page states and seven widths with zero horizontal overflow, zero external requests, and reduced-motion overrides confirmed.
- Compose: `docker compose config` rendered successfully with throwaway secrets for the default and `temporal` profiles. The non-Temporal full stack booted on 2026-11-04 with `API_PORT=14000`; API health, smoke run, artifact download, and API-restart recovery passed. On 2026-11-08 the default profile booted again on the Debian-slim API image (`migrate` exit 0, API health `ok`, smoke run `passed` in 911 ms, `result.json` HTTP 200). The full `temporal` profile booted end-to-end on 2026-11-08 (see the Temporal full-profile drill row and evidence below).
- Four-mode test matrix (2026-11-08): 137 tests total. Default 119 pass / 18 skipped; `WORKER_BROWSER_TEST=1` 126 pass / 11 skipped; `TEST_DATABASE_URL` 125 pass / 12 skipped; `TEST_DATABASE_URL` + `TEMPORAL_ADDRESS` + `WORKER_BROWSER_TEST=1` 137 pass / 0 skipped. Per-file counts include `test/server.test.js` 55, `test/e2e-postgres.test.js` 4, `test/temporal.test.js` 5, `test/temporal-recovery.test.js` 8, `test/redact.test.js` 8, and `test/worker-browser.test.js` 7. The five Temporal tests passed against a local headless dev server on `127.0.0.1:7233`; the four e2e-postgres tests passed again in the combined run.
- Worker evidence and redaction (2026-11-08): an opt-in Chromium run through the worker returned `finalUrl`, `httpStatus: 200`, `readyState: "complete"`, and empty evidence arrays on the clean fixture; a fixture throwing an uncaught error carrying a fake Bearer token produced `failed`, a non-empty `pageErrors` array with `Bearer [redacted]`, and a `result.json` free of the token; a fixture calling `console.error` still passed with the entry recorded.
- Local CI runner (2026-11-08): `npm run ci:local` reported PASS for syntax checks, `npm audit`, `npm test`, and Compose config for the default, `temporal`, and `backup` profiles in default mode.
- Scheduled backup drill (2026-11-08): `docker compose --profile backup` booted alongside the default stack; the API healthcheck reported `healthy`; 11,846-byte `agnos-<UTC>.dump` files were written with mode `0600`, retention pruned to seven, and `pg_restore --list`-compatible custom-format headers were confirmed; the stack and volumes were removed afterwards.
- Full `temporal` profile re-verification on the rebuilt worker image (2026-11-08): API and worker reported `healthy`, a smoke run passed through Temporal with workflow result `"passed"`, and the downloaded `result.json` contained the new evidence fields.
- Live Temporal full-stack drill (2026-11-06): API on 4001 with `RUN_ORCHESTRATOR=temporal` and a non-superuser `agnos_app` role, fresh fixture on 4174, real Chromium worker on 4101, local headless Temporal dev server. `POST /runs` returned `202`; the run reached `passed` in about 1 second; `result.json` (100 bytes) and `trace.zip` (3,377 bytes) downloaded with HTTP 200. Temporal describe showed WorkflowId equal to the run ID, Type `runWorkflow`, TaskQueue `agnos-runs`, Status `COMPLETED`, Result `"passed"`. The PostgreSQL row had `workflow_id` set, `attempts=1`, `completion_attempt=1`, and cleared `worker_id`/lease. A second run canceled immediately ended `canceled` in PostgreSQL with `cancel_requested_at` set and no live lease; Temporal recorded `COMPLETED` with Result `"canceled"` because cancellation is finalized inside a non-cancellable scope and the workflow returns, not Temporal status `CANCELED`. Existing services on 4000/4100/4173 were untouched; drill ports and temporary containers were removed.
- Temporal auto-setup image (2026-11-06): `temporalio/auto-setup:1.25.2` booted standalone against a disposable `postgres:17-alpine` container; gRPC became ready and the `default` namespace was describable.
- Temporal full-profile drill (2026-11-08): `docker compose --profile temporal up --build` with throwaway env, `RUN_ORCHESTRATOR=temporal`, `TEMPORAL_ADDRESS=temporal:7233`, and `API_PORT=14000`. The first boot exposed a hard failure: the `node:22-alpine` API image could not load `@temporalio/core-bridge` (`gnu_get_libc_version: symbol not found`). After switching `Dockerfile.api` to `node:22-bookworm-slim`, `migrate` exited 0, the API and worker started, and a smoke run returned `202` and reached `passed` in about 2 seconds; `result.json` downloaded with HTTP 200. `temporal workflow describe` reported workflow ID equal to the run ID, type `runWorkflow`, task queue `agnos-runs`, `COMPLETED`, result `"passed"`; the PostgreSQL row showed `attempts=1`, `completion_attempt=1`, `workflow_id` set, and a cleared lease. The stack and volumes were removed after the drill.
- Compose profile validation (2026-11-08): `docker compose config` passed for both the default and `temporal` profiles with throwaway env.
- API image base (2026-11-08): Debian slim image built successfully; migrations, app-role creation, API startup, a smoke run, and authenticated artifact download were verified inside the Compose stack.

These are functional smoke checks, not performance or security certifications. Sizes vary per run and machine.

### 9.4 SLO measurement baseline

The authenticated `/metrics` endpoint now exposes Prometheus data:

- `agnos_runs_accepted_total` and `agnos_runs_completed_total{status="…"}` (process-local; PostgreSQL dispatcher completions, lease-recovery terminal transitions, and queued cancellations flow through the same hook)
- `agnos_run_duration_seconds_sum` and `_count` (process-local)
- `agnos_uptime_seconds` (process-local)
- `agnos_runs_current{status="…"}` and `agnos_oldest_queued_run_age_seconds` (PostgreSQL mode, tenant-wide; omitted if the aggregate query fails)
- `agnos_github_status_reports_pending` and `agnos_github_status_reports_exhausted` (PostgreSQL mode, tenant-wide; omitted with the queue aggregate on failure)
- `agnos_cancel_listener_connected` and `agnos_cancel_listener_reconnects_total` (PostgreSQL mode, process-local)

The worker exposes its own authenticated Prometheus endpoint:

- `agnos_worker_runs_total{status="passed|failed|canceled"}` and `agnos_worker_admission_rejected_total` (process-local counters)
- `agnos_worker_active_runs`, `agnos_worker_queued_requests`, `agnos_worker_browser_warm`, `agnos_worker_uptime_seconds` (process-local gauges)

Both services write single-line JSON logs through `src/log.js`. API requests emit `{ts, level, service:"agnos-api", message:"request", requestId, method, path, status, durationMs}` on response finish; worker lifecycle and errors use the same envelope with `service:"agnos-worker"`. Redaction replaces configured secret strings, bearer tokens, and values under keys such as authorization, password, token, secret, apiKey, cookie, and database URL, including camelCase variants such as `accessToken`, `clientSecret`, and `databaseUrl`; strings cap at 2,000 characters, stacks at 4,000, nesting at six levels, and cycles are marked. Logs still contain run IDs and request paths; audit rows contain repository and artifact names.

`agnos_run_duration_seconds` measures acceptance or start to terminal completion, not webhook receipt to PR status delivery. Worker capacity (`active`, `queued`, configured bounds) is exposed only on the worker's authenticated `/health`, not aggregated into API `/metrics`. There is no runner-utilization, cost, webhook, or GitHub-call metric yet, no persistence across restarts, and no alerting. Numeric SLO targets remain unset because no representative workload baseline exists.

### 9.5 Knowledge graph

The graph was refreshed on 2026-11-01 before the latest orchestration, cancellation, role-safety, metrics, worker isolation, CI, GitHub retry, worker admission, artifact byte quota, dispatch concurrency, worker-fleet routing and health probing, artifact reconciliation, audit events, dead letters, PostgreSQL/backup fixes, and the Temporal adapter; those edits are not yet reflected. See:

- `graphify-out/graph.json`
- `graphify-out/GRAPH_REPORT.md`
- `graphify-out/graph.html`

The graph covers source, tests, public assets, and documentation structurally. `db/migrations/*.sql` contribute no AST nodes because the SQL parser dependency was unavailable; schema facts in this document come from direct inspection.

---

## 10. Alignment with target architecture

### 10.1 Five planes

| Plane | Target responsibility (`architecture.md`) | Current status | Gap |
|---|---|---|---|
| **1. Control and ingestion** | Auth events; dedupe/authorize runs; map changes to journeys; tenant-scoped plans/specs/run state; Temporal orchestration | Partial | API, webhook, App status, run store, audit events, serialized JSONL dispatch, bounded-concurrency PostgreSQL dispatch, repository-mapped multi-tenant webhook routing, and an optional Temporal adapter verified in the full Compose profile exist; Redis, AST planner, CLI/MCP, tenant lifecycle management, audit retention/export, and a production Temporal default are absent |
| **2. Ephemeral SUT and data** | Per-PR app/data environments, CoW branches, scrubbing, TTL/cleanup | Absent | Manual target and fixture only |
| **3. Browser execution** | Pre-warmed pool, isolated context per test, deterministic suites, evidence, resource limits | Partial | One worker process by default with bounded admission and capacity health, capacity-aware fleet routing, one context/run, one smoke test, local artifacts and byte quota; no pre-warmed pool or enforced CPU/memory/PID limits |
| **4. Model gateway** | Virtual keys, KMS envelope, provider adapters, TPM/RPM/spend budgets | Absent | No model calls |
| **5. Triage and repair** | Clean-room repro, classifier, quarantine, PR reporter, reviewed patch proposals | Absent | No triage/repair code |

### 10.2 Phase 0 checklist

Architecture Phase 0 requires: single tenant; one GitHub event path; API + Temporal + PostgreSQL; manually configured target; isolated Playwright worker; deterministic tests; basic artifacts and PR status; no autonomous code changes.

| Phase 0 item | Status | Notes |
|---|---|---|
| Single tenant | Implemented | One deployment-wide `TENANT_ID`, forced RLS, and tenant-scoped queries throughout; tenant-bound API tokens are Phase 1 work |
| One GitHub event path | Implemented (path) | `pull_request` webhook with HMAC, delivery dedupe, `GITHUB_TENANTS` repository-to-tenant routing, per-route or global installation binding, and status reporting; App registration/installation lifecycle needs operator credentials |
| API | Implemented | Local control API with bearer auth |
| Temporal | Implemented (optional mode) | `RUN_ORCHESTRATOR=temporal` adapter: one workflow per run, PostgreSQL source of truth, five live tests, a passing native drill, a unit-tested recovery loop, automated mid-execution cancellation, and a booted full `temporal` Compose profile verified on 2026-11-08; the PostgreSQL leased dispatcher remains the zero-dependency default, and cancellation is cooperative |
| PostgreSQL | Partial | Optional store, versioned migrations, forced RLS, non-superuser app role, privileged-role startup rejection, query timeouts, store-aware health, and a scheduled `backup` Compose service; integration suite and `db:init`/`db:role` executed on PostgreSQL 17.11; a live logical backup, two scratch restores, and the scheduled service succeeded; remote CI passes. No encryption, off-host copy, or PITR |
| Manually configured target | Implemented | `SUT_BASE_URL`, local-host allowlist |
| Isolated Playwright worker | Partial | Separate service/container; browser blocks service workers, WebSockets, and cross-origin requests; bounded in-process admission with capacity health; API health-probe, least-loaded fleet routing; no pre-warmed pool, autoscaling, OS sandbox, or network egress policy |
| Deterministic tests | Partial | One smoke journey with structured deterministic evidence (page errors fail the run; console and request failures recorded); browser worker test and standalone suite separate; CI job defined |
| Basic artifacts | Partial | Trace/screenshot/result; local FS, count/age retention, optional byte quota; result text redacted and capped; trace/screenshot content not redacted or encrypted |
| PR status | Partial | Pending then final status, bounded retry, mock-tested, boot/interval reconciliation, dead-letter listing and operator retry; no live App; link requires auth |
| CI/observability | Partial | Seven-job workflow (unit, PostgreSQL, browser, Compose config for three profiles, Temporal, image build, advisory image scan) with timeouts, green remotely on pin `ubuntu-24.04`; authenticated metrics/health; structured JSON logs; `npm run ci:local`. No alerts, traces, dashboards, or log shipping |
| No autonomous code changes | Implemented | No AI exploration, healing, or repair |

**Conclusion:** Phase 0 is complete within reference scope: the single-tenant slice, webhook path, API + Temporal + PostgreSQL stack, fixed target, isolated worker, deterministic smoke test, artifacts, mock-validated PR status, scheduled local backups, and a green remote CI run all exist and were exercised, including the full `temporal` Compose profile. The remaining Phase 0 validation is a live GitHub App installation, which requires operator credentials and public webhook ingress; the remaining production-ops items (encrypted off-host backups, PITR, pre-warmed Kubernetes runners, network egress policy, managed orchestration default) belong to Phase 1 infrastructure. Later phases have not started. The project is still a **Phase 0 prototype**, not a production system.

### 10.3 Architecture sections not implemented

- Run lifecycle steps 2–7 beyond basic persistence and execution: AST impact planning, environment provisioning, CoW data, tenant fixtures, deterministic suite selection, clean-room reproduction, classification/quarantine, resource destruction.
- Data model entities: `TestSpec`, `TestAttempt`, `EnvironmentLease`, `CredentialReference`. A minimal `audit_events` table now exists, but without retention, export, or coverage of read-only API access.
- Reliability controls: idempotent activities, compensating cleanup, fleet-wide queue limits, alerts, numeric SLO targets, and full cleanup. Artifact reconciliation runs at boot and on an interval over the local filesystem; PostgreSQL-only reconciliation does not exist.
- Security controls: data scrubbing, encrypted object storage, short-lived scoped credentials, KMS/BYOK, network-layer SSRF/egress enforcement. Tenant-isolation and non-superuser RLS tests now execute in the remote CI `postgres` job.
- Multi-tenancy: tenant authorization/RLS enforcement, audit events, retention controls.

---

## 11. Key design decisions and rationale

| Decision | Rationale | Consequence |
|---|---|---|
| Local-first defaults | No external accounts or cloud credentials were provided; fixture allows safe demo | JSONL and local artifacts are development-only |
| Opt-in PostgreSQL | Preserve a zero-external-service local path while adding durable state | Two stores to test and reason about; feature parity is partial |
| Fixed `smoke` suite | Prevent arbitrary command/URL execution in an early prototype | Minimal test coverage; no suite registry |
| Separate API/worker secrets | Limit blast radius if one service is compromised | Static tokens still need rotation/scoping |
| Browser origin allowlist + service-worker/WebSocket blocks | Cheap first-line SSRF/egress control | Not a network sandbox; DNS rebinding and browser internals remain |
| Artifact filename allowlist + path containment + no-follow open | Prevent traversal, symlink escape, and unexpected file serving | Does not address content sensitivity or object-store policy |
| GitHub App JWT + cached installation token | Avoid static GitHub PATs and repeated token minting | Live App registration/installation not implemented; ordered pending/final status is bounded-retry best effort |
| Installation ID binding in webhook | Reject events from other installations | Enforced per `GITHUB_TENANTS` repository route when set, otherwise globally via `GITHUB_INSTALLATION_ID`; enforcement applies only when an expected ID is configured |
| Count- and optional age-based artifact retention | Bound local disk without external lifecycle rules | No tenant/size/content policy; mtime-based deletion can remove recent-but-old-mtime data |
| Defer AI/healing/repair | Architecture gates autonomy behind review and evidence | Platform is deterministic only today |
| Refuse `NODE_ENV=production` | Explicit safety gate for local prototype | Postgres mode is not production-enabled either |
| Optional Temporal adapter behind `RUN_ORCHESTRATOR`; PostgreSQL dispatcher stays the default | Exercise durable workflow orchestration without making the zero-external-service local path depend on a Temporal server; the reference Phase 0 Compose stack boots Temporal through the `temporal` profile | Two orchestration paths to test and operate; PostgreSQL remains the source of truth; Temporal cancellation is cooperative; production default remains unresolved |
| Debian slim API image | Temporal's native core bridge requires glibc | Larger API image than Alpine; verified with migrations, API startup, runs, and artifact download |

---

## 12. Operational runbook

### 12.1 Native local mode (JSONL)

```sh
cp .env.example .env
# Set distinct API_TOKEN and WORKER_TOKEN (openssl rand -hex 32).
npm ci
npx playwright install chromium

# Terminal 1
set -a; . ./.env; set +a; npm run fixture

# Terminal 2
set -a; . ./.env; set +a; npm run worker

# Terminal 3
set -a; . ./.env; set +a; npm start
```

Create and inspect a run:

```sh
curl -sS -H "Authorization: Bearer $API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"suite":"smoke"}' http://127.0.0.1:4000/runs

curl -sS -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:4000/runs/<run-id>

curl -sS -OJ -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:4000/runs/<run-id>/artifacts/trace.zip

curl -sS -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:4000/health

curl -sS -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:4000/metrics
```

### 12.2 PostgreSQL mode

```sh
export ADMIN_DATABASE_URL='postgres://admin:password@127.0.0.1:5432/agnos'
export APP_DATABASE_PASSWORD="$(openssl rand -hex 32)"
export TENANT_ID='local'
npm run db:init
npm run db:role
export DATABASE_URL="postgres://agnos_app:${APP_DATABASE_PASSWORD}@127.0.0.1:5432/agnos"
npm start
```

`db:init` applies unapplied `db/migrations/*.sql` files under an advisory lock and records version plus SHA-256 checksum in `schema_migrations`. It is safe to re-run; a changed applied migration is rejected. `db:role` creates or updates the non-owner, `NOSUPERUSER`, `NOBYPASSRLS` app role and grants only `runs` DML plus `SELECT`/`INSERT` on `audit_events`.

Integration test (requires an admin URL so the test can create a temporary non-superuser role):

```sh
TEST_DATABASE_URL="$ADMIN_DATABASE_URL" npm test
```

Logical backup (requires `pg_dump` on the host; `BACKUP_DIR` defaults to `./data/backups`, `BACKUP_RETENTION` to 7 files):

```sh
BACKUP_DATABASE_URL="$ADMIN_DATABASE_URL" npm run db:backup
```

The helper writes a custom-format `agnos-<timestamp>.dump`, sets the dump file mode to `0600`, rejects or removes partial/empty output, and prunes older matching dumps by mtime. It was executed against the disposable PostgreSQL 17.11 cluster on 2026-11-02 and produced an 8,294-byte dump; retention=1 left exactly one file.

Restore drill against a scratch database (`--clean --if-exists` drops existing target objects; `--single-transaction` makes the clean-and-restore atomic; the confirmation variable is mandatory):

```sh
RESTORE_DATABASE_URL='postgres://admin:password@127.0.0.1:5432/agnos_drill' \
RESTORE_FILE="$PWD/data/backups/agnos-<timestamp>.dump" \
RESTORE_CONFIRM=restore npm run db:restore
```

The restore helper validates the explicit URL, file, and confirmation, passes credentials through `PG*` environment variables plus the database name via `--dbname`, wraps the restore in `--single-transaction` so a mid-restore failure rolls back instead of leaving a partial target, and reports `pg_restore` failures. Restore drills were executed on 2026-11-02 and 2026-11-03 into scratch databases: run rows, six migrations, and forced RLS were restored, and a repeat restore over the populated target succeeded. There is no schedule, encryption, off-host copy, or PITR, and no restore has been attempted against a different host or a production-sized dump.

### 12.3 Temporal mode

Temporal mode requires PostgreSQL mode and a reachable Temporal frontend. Start a local Temporal dev server on `127.0.0.1:7233` (the live tests used CLI 1.10.0 in headless mode), then:

```sh
export DATABASE_URL='postgres://agnos_app:...@127.0.0.1:5432/agnos'
export TEMPORAL_ADDRESS='127.0.0.1:7233'
export RUN_ORCHESTRATOR=temporal
npm start
```

Each run starts one workflow with workflow ID equal to the run ID on task queue `agnos-runs`; PostgreSQL remains the source of truth and the PostgreSQL dispatcher is not started. `TEMPORAL_NAMESPACE` defaults to `default`, and `TEMPORAL_RECOVERY_MS` defaults to 30000 (range 5000-3600000). Startup fails if `DATABASE_URL` or `TEMPORAL_ADDRESS` is missing. A workflow start failure marks the run failed and returns `503`. Cancellation is PostgreSQL-authoritative with a best-effort Temporal workflow cancel.

In Compose, `docker compose --profile temporal up --build` starts the optional Temporal services. Set `RUN_ORCHESTRATOR=temporal` and `TEMPORAL_ADDRESS=temporal:7233` in `.env`; Temporal gRPC is not host-published, and the UI is loopback-only on `127.0.0.1:${TEMPORAL_UI_PORT:-8233}`. This full profile was booted and verified end-to-end on 2026-11-08. The API image must be glibc-based (`node:22-bookworm-slim`); Temporal's native core bridge does not load on Alpine/musl.

### 12.4 Compose mode

`.env` must contain distinct `API_TOKEN`, `WORKER_TOKEN`, `POSTGRES_PASSWORD`, and `APP_DATABASE_PASSWORD` (use hex to avoid URL-encoding issues).

```sh
docker-compose up --build
# or, where the Compose v2 plugin is available:
docker compose up --build
```

Compose behavior:

- API: `127.0.0.1:4000`.
- One-shot `migrate` service applies `db/migrations/*.sql` as the PostgreSQL admin, then creates `agnos_app`; the API starts only after it completes and connects as `agnos_app`.
- Worker reaches fixture through `sut`; API reaches worker/Postgres through `control`.
- Artifacts persist in `run_artifacts`; JSONL state persists in `run_state` (even when Postgres is active).
- `ARTIFACT_RETENTION_DAYS` is passed to the worker; the default `0` leaves age pruning disabled.
- Optional `temporal` and `temporal-ui` services start only with `--profile temporal`; set `RUN_ORCHESTRATOR=temporal` and `TEMPORAL_ADDRESS=temporal:7233` to use them. Temporal gRPC is not host-published, and the UI is loopback-only.

### 12.5 Verification commands

```sh
node --check src/server.js
node --check src/worker.js
node --check src/capacity.js
node --check src/github.js
node --check src/postgres-store.js
node --check src/migrations.js
node --check src/db-role.js
node --check scripts/backup-db.js
node --check scripts/restore-db.js
node --check src/temporal/workflows.js
node --check src/temporal/activities.js
node --check src/temporal/orchestrator.js
npm test
WORKER_BROWSER_TEST=1 npm test
TEST_DATABASE_URL='postgres://…' npm test
TEMPORAL_ADDRESS='127.0.0.1:7233' node --test test/temporal.test.js
npm run db:init
APP_DATABASE_PASSWORD='…' npm run db:role
docker-compose config -q
docker-compose --profile temporal config -q
```

### 12.6 Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `401 Unauthorized` | Token mismatch or missing bearer header | Check `API_TOKEN`/`WORKER_TOKEN`; tokens must be 32+ chars and distinct |
| Webhook returns 404 | `GITHUB_WEBHOOK_SECRET` unset | Set secret and restart API |
| Webhook returns 403 | Installation ID absent or mismatched for the repository's route (or the global config) | Verify `GITHUB_INSTALLATION_ID`, any `GITHUB_TENANTS` entry installation IDs, and `payload.installation.id` |
| Webhook returns 401 | Bad/tampered signature or wrong secret | Recompute HMAC over raw body |
| Run stuck `queued` | Executor never ran or process crashed | Restart requeues `queued` runs; inspect logs if it stays queued |
| API exits at startup with `RUN_ORCHESTRATOR=temporal requires ...` | `DATABASE_URL` or `TEMPORAL_ADDRESS` missing | Set both; Temporal mode requires PostgreSQL |
| Run `failed` with `Run orchestration failed` and API returns `503` | Temporal frontend unreachable or workflow start rejected | Check `TEMPORAL_ADDRESS`, namespace, and Temporal service health; the run is marked failed by design |
| Temporal workflow shows `COMPLETED` but the run is `canceled` | Cancellation is finalized inside a non-cancellable scope and the workflow returns | Expected; read the PostgreSQL run state and the workflow Result (`canceled`), not Temporal status `CANCELED` |
| Worker returns `429 Worker is at capacity` | The worker's admission gate filled after the fleet health snapshot, or the per-run lock waiter bound filled | Raise worker capacity or `WORKER_MAX_LOCK_WAITERS`, add workers to `WORKER_URLS`, or lower `RUN_CONCURRENCY`. A worker `429` is now classified as deferrable capacity: in PostgreSQL mode the run returns to `queued` without consuming an attempt; JSONL mode has no defer path and still backoff-retries with an attempt consumed |
| Run `failed` with browser launch error | Chromium missing | `npx playwright install chromium` |
| Artifact 404 | Name not listed, run unknown, file pruned, traversal rejected | Check run JSON and retention |
| PostgreSQL error at startup | Schema not initialized, app role missing/privileged, or DB unreachable | Run `npm run db:init` and `npm run db:role`; use the non-owner `agnos_app` URL; check URL/network |
| `Backup failed: ... pg_dump` | `pg_dump` missing, wrong version, or database unreachable | Install matching PostgreSQL client tools and verify `BACKUP_DATABASE_URL`; partial dumps are removed automatically |
| `Restore failed: ... pg_restore` | `pg_restore` missing, file invalid, confirmation absent, or target unreachable | Install matching PostgreSQL client tools, verify `RESTORE_FILE`, set `RESTORE_CONFIRM=restore`, and confirm the scratch target |
| `Run not persisted` | Tenant/ID conflict or RLS rejection | Check tenant, row ownership, and that the API role is not a superuser |
| API refuses to start in production | `NODE_ENV=production` gate | Use development for this prototype |
| Compose config fails | Missing required secret | Set `API_TOKEN`, `WORKER_TOKEN`, `POSTGRES_PASSWORD`, `APP_DATABASE_PASSWORD` |
| GitHub status missing | App config incomplete, status API failure, or no GitHub-triggered run | Check startup config and logs; status is best effort |

### 12.7 Shutdown and restart semantics

- `SIGINT`/`SIGTERM` close the API server and end the PostgreSQL pool.
- Active run execution is not drained or resumed.
- On boot, persisted `queued` runs are requeued; JSONL `running` runs become `interrupted` or `canceled` when cancellation was requested. PostgreSQL leases are recovered separately.
- `POST /runs/:id/cancel` cancels queued runs immediately and requests cooperative cancellation of running runs; it aborts the local active worker request, or the owner aborts on its next heartbeat when another process requested cancellation. The worker closes that run's browser context on disconnect. A wedged or non-cooperating worker may continue.

---

## 13. Risk and technical-debt register

### 13.1 Highest-priority work

1. **Durable orchestration** — an optional Temporal adapter now exists alongside the PostgreSQL dispatcher. The PG dispatcher has atomic leased claims, persisted attempts, bounded transient retries, lease heartbeats, cancellation, PostgreSQL notification push with heartbeat fallback, expired-lease recovery, stale-completion/requeue fencing, idempotent completion, durable-mode run reads, cross-process webhook delivery replay, final-status notification for recovered terminal runs, boot/interval on-disk artifact reconciliation for terminal runs with an empty artifact list (local filesystem only), and deferral of worker `429` capacity rejections without consuming an attempt. Temporal mode adds one workflow per run, workflow ID equal to the run ID, task queue `agnos-runs`, a unit-tested `TEMPORAL_RECOVERY_MS` recovery loop, automated mid-execution cancellation, best-effort cancellation, and a booted full `temporal` Compose profile. Remaining: PostgreSQL-only artifact reconciliation and a production orchestration default outside the local reference stack. Boot-time GitHub final-status reconciliation, cancellation-listener connection/reconnect gauges, and a lease-recovery completion hook now exist.
2. **RLS enforcement** — non-owner `agnos_app` role, minimal grants, migration service, non-superuser isolation test, privileged-role startup rejection, and startup verification of RLS, forced RLS, and the tenant policy on both tables are implemented. The tests passed locally on PostgreSQL 17.11 and now run on every change in the green remote CI `postgres` job. Remaining: tenant-bound API authentication (Phase 1).
3. **Artifact security** — access audit for downloads now exists as durable tenant-scoped events. Remaining: redact/encrypt/object-store traces and screenshots; define retention by policy; add audit retention/export and alerting.
4. **Tenant-aware authentication** — map tokens to tenants; add authorization tests; remove deployment-wide ambient tenant as the only boundary.
5. **Worker hardening** — loopback bind, browser-level cross-origin/service-worker/WebSocket blocks, an opt-in Chromium test, deterministic page-error/console/request evidence with text redaction, bounded worker admission with `429` overflow and capacity health, artifact byte quota, and API health-probe/least-loaded fleet routing exist. Remaining: pre-warmed Kubernetes pool, autoscaling, enforced CPU/memory/PID limits, and network-layer egress/DNS controls.
6. **CI and observability** — eight-job unit/Postgres/browser/Compose-config/Temporal/docker-build/image-scan workflow with SBOM and job timeouts, a local `ci:local` runner, authenticated process-local metrics, an authenticated API healthcheck, and structured JSON logs with secret redaction exist; the merged workflow passed remotely on 2026-11-27. Remaining: add image signing, traces, log shipping/retention, persistent metrics, dashboards, and alerts.
7. **GitHub lifecycle completeness** — pending status, bounded retry/rate-limit handling, ordered per-run updates, dead-letter marking, and authenticated list/retry endpoints exist. Remaining: registration/installation flow, dead-letter alerting, and live App validation.

### 13.2 Code-level debt

- Duplicate smoke logic in worker and Playwright spec.
- No SQL parser in graphify; schema absent from graph.
- No lint, format, typecheck, coverage, or mutation testing.
- JSONL append updates grow the file indefinitely.
- `GET /runs` has no pagination; JSONL mode still slices a process-local Map.
- `result` stored only for passed runs; failed run result is represented by `error`.
- Planned DB fields (`idempotency_key`, `environment_lease`, `cost_budget_cents`) are present but unwired; `workflow_id` is wired only in Temporal mode.
- Custom migration runner has no down migrations or migration CLI beyond apply.
- Every API response has an `x-request-id`, and logs are structured JSON, but there are no structured error codes or log retention.
- Cancellation aborts the local API-to-worker request, or the owning process aborts when its notification listener fires. It remains best effort for wedged or non-cooperating worker processes.
- Worker `429` rejections are now deferrable capacity errors, but JSONL mode has no `defer()` path and still consumes attempts; capacity deferral is polling-based, so a permanently full fleet leaves runs queued indefinitely by design.
- Fleet routing uses a periodic `/health` snapshot plus process-local reservations. It does not coordinate reservations across API processes, back off from repeatedly failing workers, or autoscale the fleet; a stale probe can still send a run to a worker that has since filled.
- Worker capacity, admission state, and the same-run execution lock are process-local; there is no fleet-wide queue, quota, or cross-worker same-run serialization.
- The cancellation listener is best effort: a dropped connection reconnects after 5 seconds and heartbeat propagation covers the gap. `/metrics` reports listener connection state and reconnect count, but there are no alerts and no explicit worker-side cancellation token.
- Temporal mode adds a second orchestration path. Cancellation is cooperative and relies on PostgreSQL flags plus best-effort Temporal cancel; the recovery loop is unit-tested but not fault-injected; the full `temporal` Compose profile was booted manually but the workflow does not exercise it. Temporal records a canceled run as workflow status `COMPLETED` with result `canceled`, which can confuse operators reading Temporal alone.

---

## 14. Roadmap

### Phase 0 completion (next)

1. **Durable workflow layer** — extend the interim PostgreSQL claim queue with full reconciliation, or use the optional Temporal adapter. Persisted attempts, bounded retries, leases, heartbeats, cancellation, PostgreSQL notification push with heartbeat fallback, startup lease recovery, stale-claim fencing, idempotent completion, local request abort, worker browser close on disconnect, durable-mode reads, cross-process webhook delivery replay, terminal-status notification from lease recovery, boot-time GitHub final-status reconciliation, boot/interval on-disk artifact reconciliation (local filesystem only), deferral of worker `429` capacity rejections, and an optional Temporal adapter (one workflow per run, workflow ID = run ID, task queue `agnos-runs`, unit-tested `TEMPORAL_RECOVERY_MS` recovery, automated mid-execution cancellation, best-effort cancellation, and a booted full `temporal` Compose profile) are implemented. Remaining: PostgreSQL-only artifact reconciliation and a production orchestration default outside the local reference stack.
2. **Database productionization** — dedicated app role, RLS test, privileged-URL startup rejection, versioned migrations, query/idle/connection timeouts, store-aware health, a CI PostgreSQL job, and logical `pg_dump`/`pg_restore` helpers are defined. The integration suite and a live backup plus two restores into a local scratch database were executed on 2026-11-02. Remaining: run the CI job, schedule encrypted off-host backups, and add managed PITR.
3. **GitHub App lifecycle** — pending status, bounded retry/rate-limit handling, ordered per-run reports, non-leaking human-readable descriptions, and a durable dead-letter queue with operator list/retry are implemented. Remaining: registration/installation callback, live App validation, and dead-letter alerting.
4. **Execution hardening** — browser-level cross-origin/service-worker/WebSocket blocking, one reusable Chromium process with per-run contexts, Chromium worker tests (including an opt-in same-run duplicate serialization regression), bounded worker admission (`WORKER_MAX_CONCURRENCY`, `WORKER_MAX_QUEUE`), per-process same-run execution locking, dispatch concurrency (`RUN_CONCURRENCY`), and `WORKER_URLS` routing with health probes, least-loaded selection, and local reservations are implemented. Remaining: pre-warmed Kubernetes pool and autoscaling, cross-process and cross-worker same-run coordination, cross-process reservation coordination, enforced per-run CPU/memory/PID limits, and network-layer egress/DNS policy.
5. **Artifact lifecycle** — count and optional age retention are implemented. Remaining: redaction, encryption, object storage, policy-based retention, and access audit.
6. **CI/observability** — CI workflow (unit, PostgreSQL, browser, Compose config for default/Temporal/backup profiles, live Temporal, docker-build, and advisory image scan), authenticated metrics, store-aware health, and structured JSON logs with secret redaction are implemented; the workflow passed remotely on 2026-11-27, including a full Compose runtime smoke test. Remaining: add image signing, traces, log shipping/retention, persistent metrics, dashboards, and alerts.
7. **Baseline SLOs** — run duration and accepted/completed counters exist. Remaining: webhook receipt-to-result latency, runner utilization, failure rate, cost per run, and numeric targets after baseline measurement.

### Phase 1

Shared active-run coordination and fleet quotas, durable tenant membership lifecycle, KMS-backed virtual keys, gateway budgets, durable live-webhook/idempotency hardening, runner isolation/egress policy, retention controls.

### Phase 2

Environment adapter interface, first preview topology, scrubbed CoW/synthetic data, lease/TTL/reconciliation, migration/cleanup failure tests.

### Phase 3

AST/diff impact planning, clean-room reproduction, structured failure classification, quarantining with expiry/review, cost/reliability dashboards.

### Phase 4

Heuristic locator healing, budgeted model fallback, provenance/confidence thresholds, mutation-based evaluation, reviewed spec write-back.

### Phase 5

Isolated coding-agent workspace, minimized evidence, fresh-environment validation, draft PR proposals, mandatory human review.

---

## 15. Readiness assessment

| Dimension | Rating (1–5) | Rationale |
|---|---:|---|
| Functional prototype | 4 | One vertical slice works end to end, including failure artifacts and restart persistence |
| Security | 2 | Strong input/auth basics, a non-superuser RLS role, privileged-role startup rejection, and an append-only audit table; static tokens, artifact sensitivity, no TLS, no audit retention/export, no API tenant identity |
| Reliability | 2 | PostgreSQL leases, heartbeats, bounded retries, cancellation notification with heartbeat fallback, idempotent completion, expired-lease recovery, GitHub final-status reconciliation, boot/interval on-disk artifact reconciliation, deferrable worker `429` capacity errors, and an optional Temporal adapter (unit-tested recovery loop, automated mid-execution cancellation, booted Compose profile) improve crash behavior; JSONL remains interrupted on restart; no PostgreSQL-only artifact reconciliation or fleet-wide recovery |
| Operability | 3 | Local runbook works, migrations are versioned, health/metrics exist, PostgreSQL integration and `db:init`/`db:role` were executed, and a live backup plus two scratch restores succeeded; the full `temporal` Compose profile boots and completes runs; a scheduled local backup service runs and remote CI is green on all eight jobs; backups are unencrypted and not off-host, and PITR is absent |
| Scalability | 1 | Bounded worker admission, dispatch concurrency, and health-probe/least-loaded fleet routing exist; single-worker default, full-history boot restore, no autoscaling or cross-process reservations, quotas are process-local, and no pagination |
| Architecture coverage | 2 | Control/execution/persistence beginnings; four of five planes largely absent |
| Test depth | 3 | Good negative-path API tests, opt-in worker Chromium tests, redaction unit tests, signed-webhook repository-tenant routing tests, API-plus-PostgreSQL end-to-end tests, live Temporal tests including mid-execution cancellation, and recovery-loop unit tests (198 unit tests locally: 179 pass, 19 skipped; green remotely on all eight CI jobs); no live GitHub App, load, or security tests |
| Documentation | 4 | Architecture, README, and this report; operational gaps remain |

**Overall:** suitable for local development, demos, and architecture validation. Not suitable for untrusted repositories, production traffic, multi-tenant use, or regulated data.

---

## 16. Glossary

| Term | Meaning |
|---|---|
| **API** | Loopback control service; auth, run state, webhook, artifacts |
| **Worker** | Separate Playwright execution service |
| **SUT** | System under test; operator-configured local target |
| **Artifact** | Trace, screenshot, or result file produced per run |
| **Delivery** | GitHub webhook delivery identifier used for dedupe |
| **Installation token** | Short-lived GitHub App token for one installation |
| **RLS** | PostgreSQL row-level security |
| **Tenant** | Isolation boundary; selected per principal from static `API_TOKENS`, with `TENANT_ID` as the default webhook fallback and JSONL store context, and per repository from static `GITHUB_TENANTS` mappings |
| **Phase 0** | Architecture's single-tenant foundation phase |
| **Temporal** | Optional durable workflow engine behind `RUN_ORCHESTRATOR=temporal`; not the default |
| **BYOK** | Bring-your-own-key model gateway; not implemented |
| **CoW** | Copy-on-write database branch; not implemented |

---

## 17. Source index

| Path | Purpose |
|---|---|
| `architecture.md` | Target five-plane architecture and phased plan |
| `README.md` | Current runbook and implemented/not-implemented summary |
| `src/server.js` | API, webhook, JSONL store, execution dispatch, artifact serving, health, metrics |
| `src/dispatcher.js` | PostgreSQL leased-run dispatcher, retry policy, expired-lease recovery |
| `src/worker.js` | Playwright worker, admission/health, evidence capture, retention |
| `src/capacity.js` | Bounded FIFO concurrency gate used by the worker |
| `src/worker-pool.js` | Worker URL validation, health probing, least-loaded selection, and in-flight reservations |
| `src/log.js` | Structured JSON logger and recursive secret redaction |
| `src/redact.js` | Text redaction for run result evidence and failure messages |
| `src/github.js` | GitHub App JWT, installation token, commit status |
| `src/postgres-store.js` | PostgreSQL persistence |
| `src/migrations.js` | Versioned migration runner with checksums and advisory lock |
| `src/db-role.js` | Non-superuser application role setup and grants |
| `src/fixture.js` | Deterministic local SUT |
| `src/temporal/` | Optional Temporal workflow, activities, and orchestrator adapter |
| `public/` | Static landing page, token login page, run console, shared CSS/ES modules |
| `db/migrations/` | PostgreSQL schema migrations, constraints, RLS |
| `scripts/init-db.js` | Migration application helper |
| `scripts/ci-local.sh` | Local CI runner for syntax, audit, tests, and Compose validation |
| `scripts/create-app-role.js` | Application role setup helper |
| `test/` | Unit and integration tests |
| `test/worker-browser.test.js` | Opt-in Chromium worker isolation test |
| `test/e2e-postgres.test.js` | Opt-in API plus real PostgreSQL dispatcher end-to-end tests |
| `test/temporal.test.js` | Opt-in live Temporal adapter tests |
| `tests/smoke.spec.js` | Standalone Playwright smoke test |
| `.github/workflows/ci.yml` | Unit, PostgreSQL, browser/worker, Compose config, Temporal, docker-build, and SBOM CI jobs |
| `docker-compose.yml` | Local multi-service topology |
| `Dockerfile.api`, `Dockerfile.worker` | Image definitions |
| `.env.example` | Required/optional configuration |
| `graphify-out/` | Knowledge graph and report |

---

*End of snapshot. Update this document after each architecture-aligned slice; do not treat it as a substitute for production readiness review, threat modeling, or performance testing.*
