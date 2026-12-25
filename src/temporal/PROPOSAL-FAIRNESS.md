# Temporal fairness and payload codec migration proposal

**Status:** Proposal and review only. No migration is implemented by this document.
**Audience:** AGN-1 Tech Lead and Temporal operators. **Scope:** Temporal queue
fairness, workflow payload protection, and rollout risks for Workstream 1C.

## Current implementation

The Temporal code in `src/temporal` and dependencies in `package.json` show:

- `@temporalio/client`, `@temporalio/worker`, `@temporalio/activity`, and
  `@temporalio/workflow` are pinned to `1.25.0`. The Roadmap identifies the
  Temporal server image as `1.25`; verify the deployed image before migration.
- `orchestrator.js` creates a client and worker in the shared `default`
  Namespace unless configured otherwise. `startRun` uses `runId` as the
  Workflow ID and starts `runWorkflow` with `args: [{ runId }]` and
  `WorkflowIdConflictPolicy.USE_EXISTING`.
- `runWorkflow` receives `runId` only. Activities use it to claim/read the
  current run from the durable store; execution, lease/heartbeat, retry/defer,
  completion, and cancellation remain coordinated through that store.
- These files do not configure fairness metadata, a KMS-backed Payload Codec,
  a Temporal interceptor, or Temporal server dynamic config. `package.json`
  declares Node `>=22`; it does not pin Node.js 24.

## Proposed target and ordered migration

1. **Set a compatibility baseline.** Upgrade the Temporal server image from
   `1.25` to `v1.33.0` only with a tested, compatible TypeScript SDK set.
   Upgrade and pin all `@temporalio/*` packages together as required by the
   pinned SDK's compatibility guidance; do not infer that SDK `1.33.0` is the
   required version. Run workers on authentic Node.js 24 LTS, not Bun. Validate
   the dependency/runtime combination in CI and staging before production.

2. **Keep one shared Namespace and configure the server.** Retain a shared
   Namespace; the Roadmap defers per-tenant Namespaces until more than 50
   high-value tenants. For self-hosted Temporal, enable
   `matching.enableFairness` and remove legacy
   `matching.useNewMatcher` overrides. Validate the exact dynamic-config syntax
   against the pinned `v1.33.0` server documentation and confirm the effective
   setting at runtime. Do not assume self-hosted dynamic-config controls apply
   to Temporal Cloud.

3. **Make durable run context authoritative.** Before starting a workflow,
   resolve and validate tenant, tier, and repository context from the
   repository binding and current durable run record—not caller-supplied
   fields. Persist the validated tenant context and a defined tier snapshot (or
   policy version) with the run before attaching/starting its workflow. Missing
   or inconsistent context must fail closed. Keep `runId` as the workflow
   input; do not add tenant, repository, tier, credentials, or other run data
   to workflow arguments.

4. **Attach fairness at workflow start, not in workflow inputs.** For new
   starts, derive a validated `fairness_key` from the internal tenant ID and
   derive `priority_key` and `fairness_weight` from a Tech-Lead-approved,
   tier-weighted policy. Keep only opaque internal identifiers in scheduling
   metadata; never use customer names, repository slugs, secrets, or raw run
   content. Determine how the pinned TypeScript SDK expresses these start-time
   fields, how the server interprets them, and whether/how they appear in
   history before wiring them. The Temporal 1.33 fairness option shape and any
   assumed field names are **validation items**, not established API facts.
   Fairness metadata must not be passed as workflow arguments. If scheduling
   metadata is persisted or exposed in history/visibility, treat it as
   separately observable metadata: use opaque IDs and disclose no sensitive
   values. A Payload Codec does not automatically conceal all workflow
   metadata.

5. **Add KMS-backed payload encoding on both sides.** Configure the
   SDK-supported Payload Codec consistently for the client and worker so
   encoded payloads can be decoded by every authorized reader/worker. Define
   KMS ownership, least-privilege encrypt/decrypt access, key-version metadata,
   rotation, and retention of old decrypt capability for existing histories.
   Verify codec behavior for client writes, worker reads/writes, history reads,
   failures, and replay. Keep secrets and full run records out of Temporal
   payloads; the proposed workflow input remains the opaque `runId`.

6. **Roll out in stages with a reversible application path.** First validate
   server/SDK compatibility, dynamic config, fairness option serialization,
   codec interoperability, and replay behavior in staging. Enable fairness for
   a controlled staging workload, then canary new production starts and
   monitor per-tenant dispatch latency, completion, retries, and cancellation.
   Preserve the previous decode path during codec/key rotation. If rollback is
   needed, use the release-supported procedure to disable fairness for new
   dispatches and stop sending the new start metadata; do not assume a server
   image downgrade is safe. Do not reset or mass-restart existing workflows as
   a rollback shortcut.

7. **Use a two-tenant fairness exit test.** Queue 20 runs for tenant A alongside
   1 run for tenant B on the same fair task queue with worker capacity
   available. Pass when B is dispatched and makes progress before A's full
   backlog drains, with no starvation across repeated runs. Also verify each
   run retains correct tenant isolation, durable state transitions, retry,
   lease, and cancellation behavior. This is the Workstream 1C fairness gate;
   it does not replace the broader Workstream 1E staging exit criteria.

## Compatibility and behavior to preserve

- Keep Workflow ID equal to `runId` and preserve `USE_EXISTING` idempotency.
  Re-submitting an existing ID must not be treated as updating its fairness
  metadata; fairness is evaluated for supported new starts. Define what happens
  if a tenant's tier changes after a run is queued.
- Fairness changes task-queue dispatch selection. It is not tenant admission,
  an active-run cap, or a substitute for PostgreSQL `claimRun`, leases,
  heartbeats, durable retry/defer, completion, or cancellation. Keep those
  existing store semantics intact. The single-process `dispatcherGate` is not
  used in Temporal mode and is not a fairness control.
- Apply fairness to new starts unless a separately reviewed migration says
  otherwise. Do not rewrite or backfill old Temporal histories. Test replay of
  existing histories against the upgraded workflow bundle; use an explicit
  workflow-versioning strategy before changing deterministic workflow behavior.
  Confirm how pre-codec payloads remain readable and how in-flight/queued
  executions behave during rollout.

## Tech Lead decisions and validation gates

Sign off before implementation on: (1) tier-to-`priority_key` and
`fairness_weight` mapping, including policy changes for queued runs; (2) exact
Temporal 1.33 TypeScript SDK support, start-option shape, visibility/history
behavior, and dynamic-config syntax; (3) self-hosted Temporal versus Temporal
Cloud and its fairness/configuration implications; (4) codec/KMS ownership,
key lifecycle, worker/client decrypt roles, and old-key retention; and (5)
staging acceptance criteria, including repeat count, worker capacity, fairness
latency threshold, and required two-tenant integration setup.

**Source:** AGN-1 Architecture Update and Roadmap, Workstream 1C (and staging
exit gate in Workstream 1E), checked against the current Temporal source and
`package.json`.