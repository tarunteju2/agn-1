# Known Issues

## 2026-11-15

| # | Issue | Severity | Status |
|---|---|---|---|
| 1 | Live GitHub App installation unverified | High | Open |
| 2 | Tenant lifecycle and integrations remain static | High | Open — API principals route to tenant-bound stores (PostgreSQL multi-tenant e2e validation passed in PR #7 CI) and `GITHUB_TENANTS` maps repositories to tenants with per-route installation binding, but tenant membership is static configuration, every tenant shares one webhook secret and one GitHub App credential set, Temporal remains single-tenant, and no externally deployed multi-tenant environment has been validated |
| 3 | Live third-party API key in `.vscode/mcp.json` (file now gitignored) | High | Open — **user action: rotate the key, move it to an environment variable** |
| 4 | No CSRF protection on console actions | High | Open — mitigated by bearer header auth (no cookies) |
| 5 | No HTTPS/mTLS shipped; HSTS only when `TRUST_TLS_PROXY=1` or https `PUBLIC_BASE_URL` | High | Open — TLS termination is deployment work |
| 6 | `trace.zip` retained on disk unredacted (not downloadable) | Medium | Mitigated — withheld from artifact list until a scrubber exists |
| 7 | Rate limiting is process-local rather than shared across API processes | Low | Open — run creation, webhook delivery, and costly authenticated routes are fixed-window limited; health, run listing/lookup, static assets, and unauthenticated requests are exempt |
| 8 | CI Trivy job provides advisory image scanning, mounts the Docker socket from a mutable tag, and uses actions pinned to floating majors | Low | Open |
| 9 | `package.json` `pg` on caret range | Low | Open |
| 10 | `scripts/ci-local.sh` ships predictable local tokens/passwords | Low | Accepted — env-overridable, local CI only |
| 11 | Backups are unencrypted custom-format dumps | Low | Open |
| 12 | `src/log.js` key-name redaction narrower than response redaction | Low | Open |
| 13 | Artifact reconciliation is add-only; worker retention deletions are not reflected for terminal runs | Low | Open |
| 14 | Uncommitted frontend changes | Medium | Open |
| 15 | Tailwind 3 has high-severity Picomatch ReDoS through development-only glob scanning dependencies | High | Open — local/CI audit accepts only exact known advisory path and still requires production audit pass; review after upstream fix |

## Resolved on 2026-11-15

- Dispatcher now aborts execution on lease loss (stale-worker fencing).
- Unredacted trace archive no longer published as an artifact.
- `.gitignore` covers private keys, service-account JSON, `.vscode/`, and local tool output.
- Worker response capped (1 MiB body, 200 artifacts); queue admission capped (`maxQueuedRuns`).
- Artifact byte budget defaults to 2 GiB; pruning runs periodically and at boot.
- `/metrics` and artifact downloads carry the full security header set.
- Production mode requires `DATABASE_URL`; API image defaults to production.
- Error responses only echo allowlisted statuses.
- Process-local rate limiting for run creation and webhooks (see 2026-11-13 row 3); limits are not shared across API processes.

## 2026-11-13 (superseded rows)

| # | Issue | Severity | Status |
|---|---|---|---|
| 3 | No rate limiting | High | Resolved 2026-11-15 |
| 4 | No CSRF protection on console actions | High | Open (see above) |
