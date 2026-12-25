# Phase 1 staging exit gates

**Audience:** Release, staging, and workstream owners. Use this checklist to
collect external-staging evidence for Phase 1. It does not provision staging or
claim any gate has passed. Phase 2 stays blocked until all six gates pass on a
live two-tenant deployment.

## Before you begin

Provision a dedicated staging cluster with PostgreSQL 18, managed Valkey 9.2,
Temporal 1.33.0 or Temporal Cloud, object storage, KMS, TLS ingress, and at
least two stateless API replicas. Register a dedicated Staging GitHub App with
Checks (read/write), Pull requests (read/write), Contents (read), and Metadata
(read) permissions. Subscribe only to `pull_request`, `installation`,
`installation_repositories`, and `ping`.

Record tenant IDs, installation IDs, repository IDs, workflow IDs, artifact
keys, timestamps, and redacted logs as evidence. Never store tokens, webhook
secrets, raw payloads, cookies, or trace contents in the evidence bundle.

The commands below are candidate procedures inferred from the roadmap and
checked-out package scripts. Replace endpoint and credential placeholders with
approved staging values. No staging endpoint or live runbook exists in this
worktree, so unresolved command paths remain explicit TODOs.

## Gate 1: Dynamic tenant and RLS isolation

**Owner lane:** Tenant Platform & Data (`@tenant-platform-data`)

**Procedure:**

1. Create Tenant A and Tenant B through the staging admin API.
2. Connect as canonical runtime role `agnos_app` and confirm it has
   `rolsuper = false` and `rolbypassrls = false`. Migration 011 grants the
   compatibility alias `agn_app` only when that role exists.
3. Run cross-tenant `SELECT`, `INSERT`, `UPDATE`, and `DELETE` probes from
   Tenant A against Tenant B rows. Repeat with tenant context unset.
4. Confirm no cross-tenant rows are returned or changed and unset context fails
   closed.

**Local regression command:**

```sh
npm test -- test/tenant-registry.test.js test/migrations.test.js
```

**Staging evidence:** Redacted SQL results, role attributes, API responses, and
before/after row counts for both tenants. **TODO:** record the approved admin
API route and staging SQL connection procedure.

**Pass:** No cross-tenant rows returned or mutated; canonical runtime role
`agnos_app` is not superuser and has no RLS bypass; missing tenant context
returns zero rows / rejects writes.

**Blockers:** External staging DB/credentials and approved admin API route not
provided. Never run probes as table owner, migrator, or superuser.

## Gate 2: Live GitHub App multi-tenancy

**Owner lane:** GitHub Integrations (`@github-integrations`)

**Procedure:**

1. Install the Staging GitHub App on two separate test organizations/repos.
2. Bind Org A to Tenant A and Org B to Tenant B using immutable installation and
   repository IDs.
3. Open simultaneous pull requests in both repositories.
4. Verify separate installation tokens are minted and cached by installation
   ID, Tenant A cannot read or post to Org B, and Check Runs update on both PRs.

**Local regression command:**

```sh
npm test -- test/github-installations.test.js
```

**Staging evidence:** Redacted installation/repository IDs, token-cache key
metadata (never token values), PR URLs, and Check Run outcomes. **TODO:** record
the approved staging app install/binding command or admin route.

**Pass:** Both tenant flows succeed independently; cross-tenant access fails;
per-installation tokens remain scoped to authorized repositories.

**Blockers:** Dedicated Staging GitHub App and two isolated test organizations
not provisioned.

## Gate 3: Webhook security and idempotency

**Owner lane:** GitHub Integrations (`@github-integrations`), with Release
verification

**Procedure:**

1. Deliver a valid signed webhook and replay the same `X-GitHub-Delivery` ID.
2. Submit a tampered raw body with the original signature.
3. Rotate the webhook secret using the approved dual-secret window and deliver
   events during rotation; send a `ping` event.
4. Inspect ingress and application logs for raw secrets, headers, or payloads.

**Local regression command:**

```sh
npm test
```

**Staging evidence:** Delivery IDs, HTTP status/timing, unique database
constraint or dedup result, Temporal workflow count/IDs, rotation outcomes, and
redacted log scan. **TODO:** add the staging webhook replay command after the
receiver route and secret-rotation interface are approved.

**Pass:** Replay returns success without creating a duplicate Temporal
workflow; tampering returns `401`; rotation loses no valid delivery; logs contain
no secrets or raw webhook payloads; valid events receive `200`/`202` under 10s.

**Blockers:** Staging webhook URL and secret-rotation procedure not provided.

## Gate 4: Distributed rate limits and fairness

**Owner lane:** Workflow & Coordination (`@workflow-coordination`), with
GitHub Integrations for webhook bursts

**Procedure:**

1. Send a Tenant A burst through two or more API replicas.
2. Enqueue 20 Tenant A runs alongside one Tenant B run on the shared Temporal
   namespace with fairness enabled and tenant fairness keys.
3. Measure the global Valkey cutoff and dispatch order.

**Local regression command:**

```sh
npm test
```

**Staging evidence:** Replica IDs, request timestamps, `429` / `Retry-After`
responses, Valkey limit counters, Temporal queue/workflow identifiers, and
Tenant B dispatch latency. **TODO:** provide a repeatable load/enqueue command
and the approved quota values.

**Pass:** Shared Valkey limit fires accurately across replicas; responses
include `429` and `Retry-After`; Tenant B is dispatched without waiting behind
all 20 Tenant A runs.

**Blockers:** Two API replicas, agreed tenant quotas, and repeatable staging
load/enqueue harness not provided.

## Gate 5: Runner sandbox and egress denial

**Owner lane:** Browser Runtime & Artifacts (`@browser-runtime-artifacts`)

**Procedure:**

1. Run an adversarial probe inside the staging runner and record `id -un`.
2. Probe cloud metadata at `169.254.169.254` and PostgreSQL/Valkey endpoints.
3. Inspect runner environment variable **names only**; do not print values.
4. Verify Chromium launches with `chromiumSandbox: true`, the approved
   user-namespace seccomp profile, and no WebMCP exposure where applicable.

**Probe command examples** (run inside the runner; replace service names only
with approved staging targets):

```sh
id -un
node -e "console.log(Object.keys(process.env).sort().join('\\n'))"
curl --connect-timeout 2 --max-time 3 http://169.254.169.254/
```

The metadata request and database/Valkey connection probes must fail. Use a
runner-supported TCP probe for the managed PostgreSQL and Valkey endpoints;
**TODO:** record the exact network probe utility and destination names.

**Staging evidence:** Runner image digest, effective UID, launch configuration,
network-policy decision/logs, denied probe results, and redacted env-name list.

**Pass:** Runner uses non-root `pwuser` and Chromium sandbox; metadata, DB, and
Valkey access fail; runner contains no DB, Valkey, KMS, GitHub, or provider
credentials.

**Blockers:** External runner pool, KVM-capable isolation decision, approved
egress policy, and final runner image/profile not provided.

## Gate 6: Revocation and retention

**Owner lanes:** GitHub Integrations (`@github-integrations`) and Browser
Runtime & Artifacts (`@browser-runtime-artifacts`)

**Procedure:**

1. Uninstall the Staging GitHub App from Org B.
2. Confirm the installation event disables Org B's bindings and blocks new runs.
3. Verify artifact retention/lifecycle policy against the tenant TTL.
4. Attempt to fetch Tenant B's failure-artifact URL as Tenant A and confirm
   authorization denies access.

**Command:** No stable staging uninstall, artifact lifecycle, or download
command is defined in the checked-out repository. **TODO:** publish the approved
staging API/CLI procedure before execution.

**Staging evidence:** Installation event/delivery ID, binding status, rejected
run attempt, bucket lifecycle configuration and expiration observation, and
cross-tenant artifact request status. Do not copy artifact contents into the
report.

**Pass:** Uninstall immediately disables Org B and blocks new runs; artifacts
expire under configured policy; Tenant A cannot read Tenant B artifacts.

**Blockers:** Staging GitHub App, lifecycle policy, artifact authorization
route, and retention TTL not provided.

## Release decision

Release owns evidence collation and gate status. Mark each gate **PASS** only
when evidence comes from the external staging environment and the listed pass
criteria all hold. Any missing evidence, unresolved blocker, or failed probe is
**BLOCKED**; Phase 2 does not start until all six gates pass.
