# Phase 1 integration sequence

This plan coordinates the Phase 1 workstreams in `architecture.md`. It records sequencing and evidence requirements; it does not claim that local artifacts are integrated or that staging gates pass.

## Current baseline

The worktree contains local artifacts for all five Phase 1 workstreams. Local integration on 2026-12-25 wired 1A (persisted principal lookup and tenant registry into auth/store setup), 1B (GitHub installation lifecycle/token helpers into webhook ingress, with secret rotation and lifecycle cancellation), 1C (optional shared Valkey rate limiter with fail-closed behavior and per-tenant/per-installation keys), and 1D (Compose attaches the Playwright seccomp profile plus non-root/sandbox/shm hardening). The latest recorded local verification with disposable PostgreSQL is `npm test`: 247 tests, 235 passed, 0 failed, 12 skipped; default `npm test` without external services: 247 tests, 211 passed, 0 failed, 36 skipped; `npm run typecheck` passed. No live Valkey, real multi-replica limiter, live GitHub App, hardened-container launch, runtime egress-denial proof, or external two-tenant staging validation is established by those results.

Keep the current dirty worktree intact. No commits, pushes, or external writes are part of this plan.

## Ordered work

| Order | Workstream | Integration outcome | Evidence required before moving on |
|---|---|---|---|
| 1 | 1A — Tenant registry and database isolation | Make persisted tenant/principal lifecycle the runtime source of truth, preserve create-only config seeding, and align the pre-auth lookup with the canonical `agnos_app` role. Keep tenant-bound SQL under transaction-local tenant context. | Migration tests; principal lookup tests; cross-tenant read/write probes including unset context; runtime role reports `rolsuper=false` and `rolbypassrls=false`; safe-role startup checks pass. Production migrator ownership remains to be proven. |
| 2 | 1B — GitHub installation isolation | Connect immutable `(installation_id, repository_id)` bindings and lifecycle state to ingress routing. Ensure installation changes disable bindings, delivery replay remains idempotent, and secrets stay out of logs and workflow payloads. | Focused unit tests; two installations route only to their bound tenants; suspend/uninstall/removal prevents new runs; replay and tampered-body cases are rejected or deduplicated as specified. Then verify through live GitHub App ingress. |
| 3 | 1C — Shared admission and scheduling | Integrate the async limiter interface at API and webhook call sites only after selecting a real Valkey client/connection strategy. Keep a fallback only where the architecture explicitly allows it. Treat Temporal fairness proposal as a decision, not implemented behavior. | Multi-replica cutoff verified against real Valkey; `429` and rate-limit headers verified at call sites; Temporal version/config/SDK options validated in the selected hosting model. Fake shared-state tests do not satisfy this gate. |
| 4 | 1D — Runner and artifact boundary | Attach the reviewed seccomp profile in the target runtime, preserve non-root execution and Chromium sandbox, and prove runner isolation/egress denial. Keep traces and screenshots treated as sensitive. | Container-level launch check; runner has no control-plane credentials; egress probes deny database, coordination, metadata, and credential routes; artifact authorization and retention checks pass in staging. |
| 5 | 1E — External staging validation | Deploy a reviewed stack and exercise the six exit gates in `docs/exit-gate-staging.md` with two tenants and real GitHub App ingress. | Record reproducible staging evidence for every gate. Do not begin Phase 2 until all six pass. |

## Integration discipline

1. Review each lane’s diff against the shared dirty worktree before integrating it.
2. Keep changes isolated by file ownership; shared files such as `src/server.js`, `architecture.md`, and current-stage docs need one integrator.
3. Run focused checks for each approved integration, then rerun the full local matrix. Report skipped optional dependencies separately from passes.
4. Do not infer live-service behavior from mock clients, shared in-memory test fakes, local Compose parsing, or a passing unit suite.
5. Keep the four infrastructure choices in `infra/CI-GAP-ANALYSIS.md` open until the user signs them off.

## Explicitly not complete

- The persisted principal lookup and tenant registry are wired into the API auth and store setup, but production migration ownership by `agn_migrator` remains unverified.
- GitHub lifecycle helpers are wired into webhook ingress: lifecycle events invalidate cached tokens, remove bindings, and cancel active installation/repository runs. Binding and lifecycle state remain in-memory, and live GitHub App ingress is not proven.
- The optional shared Valkey rate limiter is wired at API, webhook, and run-create call sites with fail-closed 503 behavior, but no live Valkey server or real multi-replica cutoff test is recorded. Active-run concurrency remains process-local, and the Temporal fairness proposal is not implemented.
- Compose attaches the seccomp profile and worker sandbox/non-root/`shm_size` controls, with `cap_add: [SYS_CHROOT]` for the profile's `chroot` rule; a smoke run under that profile passed locally and in CI `compose-runtime-smoke` on 2026-12-25, while staging egress denial is not verified. The Playwright image is still mutable and below the roadmap target.
- No external two-tenant staging evidence exists. Phase 1 exit gate remains open.
