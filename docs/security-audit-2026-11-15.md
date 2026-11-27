# Security Audit — 2026-11-15

Skill: `.claude/skills/agnos-vibecoding-security-audit/SKILL.md` (Agnos vibecoding edition, 259 lines).
Method: 8 parallel Haiku finders over the skill's dimensions (secrets, auth routes, input+DB/RLS, frontend XSS, abuse/artifacts, transport/headers, production readiness, 5-plane invariants) → 2 adversarial skeptics per CRITICAL/HIGH/MEDIUM finding → completeness critic. 40 agents, 23 raw findings, 13 confirmed (3 HIGH, 6 MEDIUM, 4 LOW) plus 9 low-confidence notes.

## Confirmed findings and remediation

| # | Sev | Finding | Status |
|---|---|---|---|
| 1 | HIGH | `src/dispatcher.js`: heartbeat lease loss never aborted the running execution (zombie worker kept producing results and artifacts) | Fixed — `executeRun` passes an `AbortController` signal to `execute`; heartbeat loss aborts with "Run lease lost"; focused test `test/dispatcher-fencing.test.js` |
| 2 | HIGH | `src/worker.js`: Playwright `trace.zip` (headers, cookies, screenshots, DOM) published as downloadable artifact without redaction | Fixed (interim, skill-endorsed) — `trace.zip` excluded from the advertised artifact list until a scrubber exists; the file is retained on disk but cannot be downloaded (artifact listing is enforced) |
| 3 | HIGH | `.vscode/mcp.json`: live third-party API key hardcoded, path not ignored | Partially fixed — `.vscode/` is now gitignored. **User must rotate the key and move it to an environment variable**; the file itself was not rewritten |
| 4 | MED | `.gitignore`: no `*.pem`, `*.key`, `*.p12`, service-account patterns | Fixed — patterns added, plus `.arena/`, `graphify-out/`, `playwright-report/`, `test-results/` |
| 5 | MED | `src/server.js`: unbounded worker response body and artifact list | Fixed — 1 MiB capped reader (`RetryableError('Worker response too large')`), artifacts capped at 200 |
| 6 | MED | `src/server.js`: no admission cap on queue depth | Fixed — `maxQueuedRuns` (default 100, queued+running), `429` with `retry-after: 60` before audit/createRun |
| 7 | MED | `src/worker.js`: `ARTIFACT_MAX_BYTES` default disabled; retention only ran on run completion | Fixed — 2 GiB default (min 1) in code, `.env.example`, Compose; unref'd 5-minute prune interval (`ARTIFACT_PRUNE_MS`) plus boot-time prune |
| 8 | MED | `src/server.js`: no HSTS/TLS story; partial headers on `/metrics` and artifact downloads | Fixed — HSTS emitted when `TRUST_TLS_PROXY=1` or `PUBLIC_BASE_URL` is https; both paths now spread `STATIC_HEADERS` |
| 9 | MED | `src/server.js`: production JSONL guard unreachable in shipped images (`NODE_ENV=development`) | Fixed — guard triggers only when `NODE_ENV=production` and no `DATABASE_URL`; `Dockerfile.api` and Compose API service default to production (Compose supplies `DATABASE_URL`) |
| 10 | LOW | Trivy job mounts host Docker socket from a mutable tag; actions pinned to floating majors | Open — CI hardening |
| 11 | LOW | Authenticated read routes (`/audit-events`, `/metrics`, artifact download, cancel/retry) not rate-limited | Open — audit-write amplification remains |
| 12 | LOW | `package.json`: `pg` on caret range | Open — pin exact |
| 13 | LOW | `scripts/ci-local.sh`: predictable local tokens/passwords overridable by env | Open — acceptable for local CI, note only |

## Low-confidence notes (not remediated)

Unencrypted backup dumps; narrower key-name matching in `src/log.js`; artifact reconciliation add-only; `O_NOFOLLOW` covers only the final path segment; two non-JSON paths hand-rolled headers (now fixed with STATIC_HEADERS); JSONL fallback state files not ignored.

## Verification

Full matrix after remediation, 2026-11-15:
`WORKER_BROWSER_TEST=1 TEST_DATABASE_URL=... TEMPORAL_ADDRESS=... npm test` → **146 tests, 146 pass, 0 fail, 0 skipped** (PostgreSQL 17.11 disposable cluster, live Temporal dev server, Chromium + headless shell).
`git diff --check` clean.
