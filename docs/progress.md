# Progress

## Current Phase 1 update — 2026-12-25

Local worktree evidence only; external staging exit gate remains open.

- **1A:** Persisted principal lookup and tenant registry are wired into API authentication and runtime store seeding. PostgreSQL integration and principal-lookup tests passed locally. Production migration ownership by `agn_migrator` remains unverified.
- **1B:** GitHub installation bindings, token cache, and HMAC helpers are wired into webhook ingress. Numeric installation/repository binding resolution, `GITHUB_WEBHOOK_SECRET_PREVIOUS` rotation, lifecycle-triggered token invalidation, and cancellation of matching active runs are implemented. Bindings and lifecycle state remain in-memory; live GitHub App ingress is not proven.
- **1C:** `redis@6.4.0` is pinned; `src/valkey-rate-limiter.js` and the async shared limiter are wired at API, webhook, auth, and run-create call sites with per-tenant/per-installation keys and fail-closed 503 behavior when `VALKEY_URL` is configured. No live Valkey server or real multi-replica cutoff test was run; active-run concurrency remains process-local, and the Temporal fairness proposal is not implemented.
- **1D:** Compose worker hardening now sets `user: pwuser`, `AGN_CHROMIUM_SANDBOX: "true"`, `shm_size: 2gb`, and attaches `infra/security/playwright-seccomp.json`. The profile allows `chroot` only with `CAP_SYS_CHROOT`, so Compose adds `cap_add: [SYS_CHROOT]`; with that grant the hardened worker completed a smoke run locally and in CI `compose-runtime-smoke` on 2026-12-25. Egress denial remains unverified; the Playwright image is still mutable and below the roadmap target.
- **1E:** Proposal-only staging manifest, CI gap analysis, and six-gate checklist remain; no external staging deployment or two-tenant gate run completed.
- **Verification:** with disposable PostgreSQL at `postgresql://tarun@localhost:5432/agn_test`, `npm test` completed 247 tests: 235 passed, 0 failed, 12 skipped. Default `npm test` without external services: 247 tests, 211 passed, 0 failed, 36 skipped. `npm run typecheck` passed. GitHub Actions runs `51708492144` (PR) and `51708482412` (push) passed all eight CI jobs on 2026-12-25, including `browser` and `compose-runtime-smoke`. Skips are optional Temporal/worker-browser suites. These checks are not staging evidence.

## Prior session — 2026-11-27

**Date:** 2026-11-27
**Status:** Phase 0 CI is green after merging PR #1. The workflow passed unit, PostgreSQL, browser, Compose configuration/runtime smoke, Temporal, Docker build, and image-scan jobs. The API image now includes the Compose migration scripts, and the image-scan job reclaims Docker disk space before rebuilding scan images. The Tailwind 3 transitive Picomatch advisory remains development-only and is handled by the scoped audit check. Phase 1 per-tenant API store routing was merged in PR #7; local CI and all eight GitHub CI jobs passed, including PostgreSQL multi-tenant end-to-end coverage. GitHub webhook tenant routing was then merged in PR #9 (`d07a04e`) after GitHub Actions run `46045905512` passed all eight jobs: pull-request webhooks route each repository through its `GITHUB_TENANTS`-mapped tenant store with per-route or global installation binding and default-tenant fallback.

### 2026-11-27
- Fixed the Compose runtime smoke failure caused by migration scripts missing from the API image.
- Fixed the image-scan runner's disk exhaustion by reclaiming Docker space before building scan images.
- Merged PR #1 into `phase-0-baseline`; GitHub Actions run `45937400583` passed all eight jobs.
- Started the Phase 1 foundation branch from the merged baseline. Added tenant-bound API principals through `API_TOKENS` JSON configuration while retaining the single-token local fallback; the original principal slice used one `TENANT_ID` storage context.
- Added API role enforcement for write operations: `read-only` principals can use read routes, while `operator` and `admin` may create runs, cancel runs, and retry GitHub status reports.
- Hardened principal configuration: `API_TOKENS` must be a non-empty JSON array of supported roles and valid tenant IDs; configured principals replace the legacy `API_TOKEN` principal, and their secrets are included in logger redaction.
- Updated Compose to allow `API_TOKENS`-only deployments and select a configured principal for the API healthcheck. Expanded the Compose runtime CI smoke test to exercise an explicit operator principal.
- Added per-tenant API stores for configured principals and routed run, audit, metrics, artifact, restore, and cancellation operations through the authenticated tenant. JSONL tenants use `STATE_FILE` for `TENANT_ID` and a tenant-suffixed path for other IDs; PostgreSQL stores bind their own tenant context.
- Added two-tenant API isolation tests for creation, listing, single-run lookup, and cancellation, plus PostgreSQL multi-tenant end-to-end coverage. Added a shared dispatcher gate to keep `RUN_CONCURRENCY` process-wide; GitHub webhooks remain on the default tenant and Temporal remains single-tenant.
- `npm run ci:local` passed, including typecheck, frontend build, 12 console browser tests, syntax checks, dependency audit, unit tests (175 passed), and Compose validation. PostgreSQL and standalone worker-browser tests were skipped locally because their environment variables were not configured.
- Merged PR #7 after GitHub Actions run `46021659324` passed all eight jobs; its PostgreSQL job executed the new multi-tenant API integration test successfully.
- Added `GITHUB_TENANTS` as static JSON configuration mapping repositories to tenants with an optional per-route installation ID. Pull-request webhooks now route each repository through its mapped tenant store instead of always using the default tenant; a route's installation ID is enforced for its repositories and falls back to the global `GITHUB_INSTALLATION_ID`, while unmapped repositories keep using the default tenant. Delivery deduplication stays tenant-scoped so one replayed delivery can still create runs for different tenants.
- Allowed starting with only the GitHub App credentials plus per-route installation IDs when no global installation applies, and made pending/final status reporting cover every routed tenant through its own resolved installation token.
- Covered routing, route-level/global installation enforcement, default-tenant fallback, cross-tenant delivery handling, and constructor rejection of routes without a configured tenant store in webhook unit tests alongside configuration parse tests. Local validation: full unit suite 198 tests / 179 passed / 19 environment-dependent skips; the PostgreSQL integration file also ran against a disposable local PostgreSQL 17 cluster (5/5 passing), and `npm run ci:local` finished RESULT: PASS.
- Merged PR #9 (`d07a04e`) after GitHub Actions run `46045905512` passed all eight jobs, with its unit job covering the new repository-tenant webhook routing suite.
- Added `AUTH_RATE_LIMIT` for process-local fixed-window throttling of costly authenticated routes while preserving unauthenticated, static, health, and run polling behavior. Added configuration wiring, focused route-budget tests, Compose/.env documentation, and updated S9 documentation. Local validation: `npm test` passed 180 with 19 environment-dependent skips; `npm run ci:local` passed.

## Historical Phase 1 workstream snapshot — 2026-12-24 (superseded by 2026-12-25 update)

Local worktree evidence only; external staging exit gate remains open.

- **1A:** Tenant registry and SECURITY DEFINER principal lookup artifacts are present. PostgreSQL integration and adversarial probes passed locally. Lookup is not wired into the server auth path; migration owner `agn_migrator` remains unverified in production.
- **1B:** Local in-memory immutable-ID binding, token-cache, and HMAC helpers plus focused tests are present. They are not wired into webhook ingress; lifecycle events do not invalidate cached tokens, state is not durable, and no live App ingress was exercised.
- **1C:** Rate-limiter module and Temporal fairness proposal exist. Lane reports typecheck pass and focused tests 5/5 against shared in-memory fake state; no Valkey package/server or real multi-replica test was verified. Integration remains pending; live API still uses process-local limits.
- **1D:** Chromium sandbox enforcement and seccomp profile are present. Current Compose does not attach the profile; staging egress/sandbox behavior remains unverified.
- **1E:** Proposal-only staging manifest, CI gap analysis, and six-gate checklist are present. No external staging deployment or two-tenant gate run completed.
- **Verification:** with disposable PostgreSQL at `127.0.0.1:55432`, `npm test` passed 214 of 226 tests, failed 0, skipped 12; `npm run typecheck` passed. Skips are optional Temporal/worker-browser suites. These checks are not staging evidence.

## Completed

### 2026-11-13
- Created `CLAUDE.md` with project rules and folder map.
- Created `docs/progress.md`, `docs/decisions.md`, and `docs/known-issues.md`.
- Created `.claude/agents/builder.md` and `.claude/agents/reviewer.md`.
- Created `.claude/skills/reflect/SKILL.md`.

### 2026-11-15
- Imported the verified API rate-limiting patch (fixed-window per remote address: 10 run creations/min, 60 webhook deliveries/min, 10k key cap, `retry-after` on 429) from isolated worktree `agent-ab1b0fb3ab40847e3`.
- Imported the finite artifact-retention patch (age-based pruning default 30 days, `WORKER_BROWSER` unaffected) from isolated worktree `agent-a832d64f81ad3a478`.
- Fixed trailing whitespace in `public/index.html` and `public/login.html`; `git diff --check` is clean.
- Fail-closed audit: PostgreSQL store now exposes `cancelRunWithAudit` and `retryStatusReportWithAudit`, writing the accepted audit event in the same transaction as the mutation (rollback on audit failure). The API feature-detects these methods and returns 503 instead of a silent success when the fallback post-mutation audit fails.
- Documented the Phase 0 boundary: single-tenant `TENANT_ID` plus shared bearer auth are intentional; multi-tenant caller identity and RBAC are Phase 1 (not started).
- Test matrix (2026-11-15): default 142 tests / 124 pass / 18 skipped; + `TEST_DATABASE_URL` 130 pass / 12 skipped; + `TEMPORAL_ADDRESS` 135 pass / 7 skipped; full matrix with `WORKER_BROWSER_TEST=1` and both services executing at session end.

### 2026-11-15 — Landing evidence-journey UI

- Added one-time CSS reveal choreography to three run steps and three evidence cards, guarded by landing-page JS and disabled for reduced-motion users. Uses vanilla HTML/CSS/JS, informed by 21st.dev timeline/reveal references; no framework or hosted generation.
- Corrected homepage artifact copy: trace archive is retained locally but withheld from downloads until scrubbing. Replaced simulated queue identity/status with static illustrative slots. Updated CTA/footer/boundary copy; recorded visual direction in `.21st/design.json`.
- Focused checks pass: `node --check public/app.js`, `git diff --check`, assertions for evidence claims, trace filtering, queue labeling, three-step/cards, animation start and reduced-motion.
- Browser spot check at `http://127.0.0.1:4000/`: target loads; reveal active; responsive captures at 375, 768, 1280 px. Initial pass found six CSP violations from inline `style` attributes used for stagger order; replaced them with CSS classes and fixed delays. Follow-up focused assertion confirms no inline style attributes remain. Screenshot display was unavailable.
- Historical `npm test` rerun: 146 tests total, 128 pass, 0 fail, 18 skipped (optional PostgreSQL, Temporal, and browser-worker integrations not enabled). `npx html-validate public/index.html` invocation was blocked by auto-mode permission classifier. HTMLParser reports balanced tags; `node --check public/app.js`, `git diff --check`, and eight focused content/motion/security assertions pass.
- Final browser check on the existing local server confirms zero inline style attributes, `data-journey-reveal=ready`, `journey-rise` on loop/evidence, and static-queue note. Browser's error log still shows six historical CSP violations timestamped `2026-11-15T22:11:53Z` from the earlier inline-style build; no fresh navigation validation available because browser console cache was retained. Responsive screenshots captured at 375, 768, 1280 px; screenshot display unavailable. Reduced-motion source rule exists but no browser-emulated reduced-motion run completed.

### 2026-11-15 — Security audit (Agnos vibecoding skill)

- Ran the 5-plane audit: 8 Haiku finders, 2 adversarial skeptics per CRITICAL/HIGH/MEDIUM finding, completeness critic; 40 agents, 13 confirmed findings (3 HIGH, 6 MEDIUM, 4 LOW). Report: `docs/security-audit-2026-11-15.md`.
- Remediated all HIGH and MEDIUM findings except the user-action key rotation: dispatcher aborts execution on lease loss; `trace.zip` withheld from artifacts until an artifact scrubber exists; `.vscode/` + key/service-account patterns gitignored; worker response capped at 1 MiB and artifacts at 200; `maxQueuedRuns` admission cap; `ARTIFACT_MAX_BYTES` 2 GiB default with periodic prune; HSTS behind `TRUST_TLS_PROXY`/https `PUBLIC_BASE_URL`; production guard requires `DATABASE_URL`; full security headers on `/metrics` and artifact downloads; error echo allowlist.
- Final full matrix: `WORKER_BROWSER_TEST=1` + `TEST_DATABASE_URL` + `TEMPORAL_ADDRESS` → **146 tests, 146 pass, 0 fail, 0 skipped**.
- Open (user action): rotate the third-party API key in `.vscode/mcp.json` and move it to an environment variable.

## Current Session — 2026-11-17

- Ran full matrix: `TEST_DATABASE_URL` + `TEMPORAL_ADDRESS` + `WORKER_BROWSER_TEST=1 npm test` → 148 pass, 0 skipped, 0 failures.
- `npm run ci:local` initially passed all sections using broad `ALLOW_KNOWN_DEV_AUDIT_FINDINGS=1`; that fallback was too permissive. Replaced with `scripts/audit-dependencies.js`, which accepts only the current 10-package Tailwind 3 / Picomatch advisory graph, requires production audit to pass, and rejects unexpected packages, severities, dependency edges, or advisory IDs.
- Audit helper tests: 4 pass. Audit-helper command passes against current audit report; production-only audit reports 0 vulnerabilities.
- Default and Temporal Docker Compose smoke tests passed earlier in this session. Backup-profile boot attempt timed out; Docker Desktop later became unavailable, so cleanup/state could not be verified.
- Final full CI rerun after audit-helper changes was blocked by filesystem `Resource deadlock avoided` errors and unavailable PostgreSQL/Temporal services; do not claim it passed.
- `git diff --check` and repository status could not be completed reliably because local Git returned `mmap failed: Resource deadlock avoided`.
- Third-party key rotation remains user action. No commit created; tree remains heavily staged/modified/untracked.

## Current Session — 2026-11-21

- Reviewed the current branch and recent Phase 0 history. The five-plane `architecture.md` remains a proposed target; `docs/current-stage.md` classifies the shipped system as a late Phase 0, single-tenant local-first prototype. Phase 1 was not started.
- Set the API container runtime default to `NODE_ENV=production`, matching the documented decision and activating the existing fail-closed PostgreSQL requirement for standalone container runs. Added `test/dockerfile-api.test.js` to guard the image default.
- Repaired the empty Tailwind config with explicit frontend/component content globs. This restores generated utility classes; it fixed a reproduced 320px console overflow caused by the footer canvas rendering at 332px.
- Verification: `WORKER_BROWSER_TEST=1 npm test` → 185 tests, 174 passed, 11 skipped, 0 failed; `npm run test:console` → 12 passed; `npm run typecheck` and `git diff --check` passed. The CSS and frontend builds completed as part of the console suite.
- Infrastructure checks remain partial: `docker compose --env-file .env.example config --quiet` passed with throwaway required secrets, but the Docker daemon is unavailable and PostgreSQL on 127.0.0.1:55432 and Temporal on 127.0.0.1:7233 were not running. Container execution, PostgreSQL integration, and Temporal integration were therefore not rerun.
- Preserved the pre-existing Tailwind/test edits and nested worktree state. No project changes were staged or committed; generated root Graphify cache updates from inspection were restored. Moving the ignored Playwright `test-results/` directory to scratch failed with `Resource deadlock avoided`, so that ignored output remains.

## Next Steps

- Once Docker Desktop recovers, inspect and remove only Agnos verification containers/volumes; rerun full `npm run ci:local` matrix.
- Review the audit exception and wait for upstream dependency fix; avoid broad `npm audit` bypass.
- Review staged and unstaged changes separately; establish clean Phase 0 commit.
- Rotate the exposed local third-party key.
- Keep Phase 1 boundary until explicitly approved.
