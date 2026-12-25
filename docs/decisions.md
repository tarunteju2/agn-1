# Decisions

## 2026-11-13

**Decision:** Adopt orchestrator-and-workers system with Haiku workers.
**Reason:** Increase efficiency. Delegate implementation to workers.
**Evidence:** `CLAUDE.md` rules.

**Decision:** Use builder and reviewer agents.
**Reason:** Separate implementation from review. Reduce risk of self-review.
**Evidence:** `.claude/agents/builder.md`, `.claude/agents/reviewer.md`.

**Decision:** Use reflection skill for session cleanup.
**Reason:** Track what went wrong. Propose skill edits.
**Evidence:** `.claude/skills/reflect/SKILL.md`.

## 2026-11-15

**Decision:** State mutations fail closed when the accepted audit event cannot be written. The PostgreSQL store runs cancellation and status-report retry together with their audit insert inside one transaction (`cancelRunWithAudit`, `retryStatusReportWithAudit`); a failed insert rolls the mutation back. The API feature-detects these methods and falls back to a post-mutation audit check that returns 503 instead of a silent success.
**Reason:** An unrecorded mutation is unauditable; Phase 0 must not report success when the audit trail is missing.
**Evidence:** `src/postgres-store.js` (`insertAudit`, `cancelRunWithAudit`, `retryStatusReportWithAudit`), `src/server.js` cancel/retry handlers, `test/server.test.js` atomic tests, `test/postgres-store.test.js` rollback assertions.

**Decision:** Rate limiting applies in-process per remote address over a fixed window (10 run creations/min, 60 webhook deliveries/min, 10k key cap) and answers 429 with `retry-after`.
**Reason:** Cheapest correct Phase 0 protection; no external dependency.
**Evidence:** `src/server.js` `allowRateLimited`, `rateLimitResponse`; tests in `test/server.test.js`.

**Decision:** Artifact age retention defaults to 30 days (`ARTIFACT_RETENTION_DAYS`), keeping the newest 50 runs by default.
**Reason:** Unbounded artifact growth on a local-first prototype; 30 days matches the operational window.
**Evidence:** `.env.example`, `docker-compose.yml`, `src/worker.js`, `test/worker.test.js`.

**Decision:** Phase 0 boundary is a single tenant (`TENANT_ID`) with shared bearer auth; multi-tenant caller identity and RBAC are Phase 1 work and must not be started implicitly.
**Reason:** Keeps the vertical slice honest and prevents silent scope creep into identity work.
**Evidence:** `src/postgres-store.js` tenant scoping/RLS, `src/server.js` bearer check, `docs/current-stage.md` classification.

**Decision:** A patch is only accepted after it is applied to the primary checkout and its tests pass there; worktree-only evidence is insufficient.
**Reason:** Isolated worktree results do not prove behavior on the primary tree (conflicts, drift).
**Evidence:** This session applied rate-limiting and retention patches to the primary checkout and re-ran the suite (`npm test`, 142 tests).

## 2026-11-16 — Bounded run conversation context

**Decision:** Allow optional `conversationContext` on API-created smoke runs as trimmed, bounded inert operator text. Do not expose raw text publicly or use it as execution instructions, target selection, credentials, model prompt, or tenant identity. PostgreSQL remains durable authority; Temporal carries run ID only; JSONL preserves local snapshots.
**Reason:** Give operator a run-scoped context channel without crossing Phase 0 into chat history, autonomy, or multi-tenant identity.
**Evidence:** `src/run-context.js`, `src/server.js`, `src/postgres-store.js`, `db/migrations/007-run-conversation-context.sql`, `frontend/console.jsx`, `test/server.test.js`, `tests/console.spec.js`.

## 2026-11-15 — Landing evidence journey

**Decision:** Use a brief, one-time staggered reveal on homepage run steps and evidence cards; keep static content available and skip reveal under `prefers-reduced-motion`. Use vanilla CSS/JS, informed by 21st.dev timeline and scroll-reveal patterns; no React/Motion dependency or hosted generation.
**Reason:** Make trigger → execution → evidence sequence easier to scan without changing Agnos' dark editorial identity or implying autonomous/live behavior.
**Evidence:** `public/index.html`, `public/app.js`, `public/theme.css`, `.21st/design.json`; focused reduced-motion/content checks and local-browser inspection.

## 2026-11-15 — Security audit remediation

**Decision:** The dispatcher aborts a running execution when its heartbeat loses the lease (`AbortController` + "Run lease lost"), matching the Temporal activity path.
**Reason:** Zombie workers must not keep producing results/artifacts after a superseding claim.
**Evidence:** `src/dispatcher.js` `startHeartbeat`/`executeRun`, `test/dispatcher-fencing.test.js`.

**Decision:** `trace.zip` is withheld from the advertised artifact list until an artifact scrubbing pass exists (skill-endorsed interim).
**Reason:** Playwright traces contain unredacted Authorization/Cookie headers and screenshots; artifact download is gated by the advertised list.
**Evidence:** `src/worker.js` artifact list filter, `test/worker-browser.test.js`.

**Decision:** Run admission is capped by `maxQueuedRuns` (default 100, queued+running) with 429 + `retry-after`; per-address rate limits stay 10/min run-create and 60/min webhook.
**Reason:** Bounded backlog; a single client cannot starve the fleet.
**Evidence:** `src/server.js` POST /runs handler, queue-cap test.

**Decision:** `ARTIFACT_MAX_BYTES` defaults to 2 GiB (min 1) and pruning runs every `ARTIFACT_PRUNE_MS` (default 5 min, unref'd) plus at boot, not only on run completion.
**Reason:** Idle fleets must still expire artifacts; an unlimited default defeats the cap.
**Evidence:** `src/worker.js`, `.env.example`, `docker-compose.yml`, `test/worker-browser.test.js`.

**Decision:** HSTS is emitted only when TLS termination is expected (`TRUST_TLS_PROXY=1` or `PUBLIC_BASE_URL` starts with `https://`); production mode requires `DATABASE_URL` and the API image defaults to `NODE_ENV=production`.
**Reason:** Plaintext loopback dev stays warning-free while shipped containers refuse the JSONL fallback.
**Evidence:** `src/server.js` `HSTS_HEADERS`/production guard, `Dockerfile.api`, `docker-compose.yml`.

**Decision:** `.gitignore` covers private keys, service-account JSON, `.vscode/`, `.arena/`, `graphify-out/`, and Playwright output.
**Reason:** Prevent committed credentials and untracked local state from entering history.
**Evidence:** `.gitignore`.

## 2026-12-25 — Browser bundle hardening

**Decision:** The shipped console bundle (`public/client.js`) is hardened at build time with BLA (`bla-agents` 3.13.1, `balanced` intensity) by `scripts/harden-frontend.js`, and `Dockerfile.api` builds the bundle with `NODE_ENV=production` and deletes `public/client.js.map`.
**Reason:** The bundle is the only artifact an outsider can read; the old image build also shipped the full original source inside the unserved sourcemap. Server source stays untouched because the repository is public.
**Evidence:** `scripts/harden-frontend.js`, `package.json` (`harden:frontend`, `build:release`), `Dockerfile.api` build stage, `test/frontend-hardening.test.js`, `docs/reverse-engineering-hardening.md`; 12/12 `tests/console.spec.js` pass against the hardened bundle.

**Decision:** BLA is a devDependency only; the runtime image never installs it, and hardening is skipped with `BLA_SKIP_FRONTEND_HARDENING=1`.
**Reason:** The shield is a build step, not a runtime dependency, and must be trivially disableable if it ever breaks a release.
**Evidence:** `Dockerfile.api` runtime stage (`npm ci --omit=dev`), `scripts/harden-frontend.js` env guard.
