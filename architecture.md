# Infrastructure Architecture: Autonomous AI QA Platform

**Source:** `/Users/tarun/Downloads/arch.pdf` (14 pages)  
**Status:** Proposed target architecture; PDF describes concepts, not a validated production implementation.

## Executive summary

Build a multi-tenant platform that receives repository changes, decides which browser journeys are affected, provisions isolated application/data previews, runs Playwright tests, and reports reproducible defects. Five planes separate control, ephemeral environments, execution, model access, and triage. Start with a single-tenant MVP and deterministic tests; add autonomous exploration, healing, and repair only behind review gates.

## System context

```mermaid
flowchart LR
  Dev[Developer / CI] -->|PR webhook or CLI| CP[Control plane API]
  CP --> WF[Temporal workflows]
  CP --> DB[(PostgreSQL control data)]
  CP --> R[(Redis coordination / limits)]
  WF --> AST[Diff impact planner]
  WF --> EF[Environment factory]
  EF --> PREV[Ephemeral app + scrubbed CoW data]
  WF --> RUN[Isolated Playwright runner pool]
  RUN -->|virtual key only| GW[BYOK model gateway]
  GW -->|provider credentials| LLM[Configured model providers]
  RUN --> ART[Traces / screenshots / reports]
  ART --> TRI[Clean-room triage and classification]
  TRI --> GH[PR status / report / optional patch proposal]
```

## Planes and responsibilities

| Plane | Components | Responsibilities and boundaries |
|---|---|---|
| **1. Control and ingestion** | GitHub App/webhooks, CLI/MCP ingress, API, AST/diff planner, Temporal, PostgreSQL, Redis | Authenticate events; deduplicate and authorize runs; map changes to covered journeys; persist tenant-scoped plans, specs, and run state; orchestrate durable workflows. |
| **2. Ephemeral SUT and data** | Environment factory, isolated Kubernetes namespaces or mesh-diverted services, CoW database branches, data scrubbing | Create per-PR application/data environments; propagate run routing identity; enforce TTL and cleanup; prevent production PII/PHI from reaching test environments or model providers. |
| **3. Browser execution** | Pre-warmed worker pool; one isolated browser context per test; Playwright; artifact collector | Execute compiled deterministic tests; collect structured results and evidence; apply resource limits; never receive raw BYOK credentials. |
| **4. Model gateway** | Virtual keys, KMS envelope encryption, provider adapters, centralized TPM/RPM and spend limits | Keep provider secrets out of runners; authorize scoped requests; enforce budgets, limits, audit, and provider routing/failover. |
| **5. Triage and repair** | Clean-room reproducer, failure classifier, quarantine, PR reporter, optional coding-agent reviewer | Re-run failures in fresh state; distinguish client, scenario, environment, and stale-test failures; deduplicate; propose changes with evidence. No automatic merge. |

## Primary run lifecycle

1. Receive GitHub PR/push event or CLI request. Verify signature/identity, tenant, repository installation, and idempotency key.
2. Persist run and enqueue a Temporal workflow. Compute changed-file impact against repository graph and test metadata; skip expensive provisioning only when impact is confidently empty.
3. Provision isolated application services and a CoW database branch from an approved, scrubbed source. Apply migrations; assign run-scoped routing keys and TTL.
4. Create independent tenant/test fixtures using application-supported setup APIs. Claim isolated runners and execute the impacted deterministic Playwright suite.
5. Resolve actions in order: cached deterministic locator; local heuristic fallback; budgeted text model; visual model only when needed. Emit decision, confidence, and cost metadata.
6. On failure, reproduce in a fresh browser and tenant state. Classify result, quarantine only confirmed flaky cases, and publish concise PR status with trace/screenshot links.
7. Destroy ephemeral resources on completion, cancellation, PR close/merge, and TTL expiry. Retain only policy-approved artifacts and audit records.
8. Optional repair workflow creates a branch and patch proposal, reruns validation, and requests human review. Merge remains a repository-owner action.

## Logical deployment

### Local development

Docker Compose may host API, PostgreSQL, Redis, Temporal, gateway, and a small runner pool. Use mock provider and mock environment adapters by default. Do not expose database, Redis, Temporal UI, or gateway ports beyond the developer machine.

### Production

- **Kubernetes:** Separate control-plane, runner, and ephemeral-SUT node pools/namespaces; network policies deny runner access to control databases and cloud metadata endpoints. Apply pod security restrictions, non-root users, read-only root filesystems where compatible, CPU/memory/PID limits, and per-tenant concurrency quotas.
- **State:** Managed PostgreSQL with backups/PITR and tested restore; managed Redis for coordination (durable workflow truth stays in Temporal/PostgreSQL); Temporal deployment with persistent, monitored backing store and worker queues per workload class.
- **Secrets:** KMS-backed envelope encryption for BYOK keys; workload identity for cloud APIs; short-lived scoped credentials; secret redaction in logs/artifacts. Never pass provider keys into browser containers.
- **Ingress:** TLS-terminated public webhook/API gateway, signature verification, rate limiting, WAF as appropriate. Keep internal services private; restrict Temporal UI and administrative endpoints.
- **Artifacts/telemetry:** Encrypted object storage for traces/screenshots with tenant/run-scoped access and short retention; metrics/logs/traces with tenant-safe labels and secret/PII scrubbing.
- **Delivery:** Immutable image digests, SBOM and vulnerability scanning, staged rollout, migration compatibility, and rollback path.

## Core data and trust boundaries

- `Tenant` → users, repository installations, model-key references, policies.
- `TestSpec` → versioned source file, status (draft/published/rejected), journey links, selector cache and provenance.
- `Run` → tenant, commit, idempotency key, workflow ID, environment lease, cost budget, terminal state.
- `TestAttempt` → run, isolated test identity, result, classification, artifact references.
- `EnvironmentLease` → PR/run identity, namespace/branch handles, routing key, TTL, cleanup state.
- `CredentialReference` → KMS ciphertext and provider metadata; raw plaintext accessible only within gateway process after authorization.
- `AuditEvent` → actor, tenant, operation, resource, timestamp, outcome; do not include secrets or sensitive page content.

Enforce tenant identity in service authorization and PostgreSQL RLS (defense in depth). Treat repository source, web pages, browser DOM, model responses, logs, and test artifacts as untrusted input. Do not let generated content directly run shell commands, access arbitrary URLs, or change infrastructure policy.

## Reliability and operations

- Temporal activities must be idempotent or use explicit deduplication; external provisioning steps need compensating cleanup on retry/cancel.
- Use bounded retries with backoff for transient provider/platform failures; do not retry deterministic test failures indefinitely.
- Apply per-tenant and global queue limits, runner concurrency caps, and model TPM/RPM/spend budgets before dispatch.
- Alert on stuck workflows, environment cleanup backlog, runner saturation, provider 429/5xx rates, repeated test flakiness, budget exhaustion, and backup/restore failures.
- Track run-level SLOs: webhook-to-result latency, provisioning latency, runner utilization, reproducibility rate, false quarantine rate, cost per PR, and leaked-resource count. Set numeric targets only after baseline measurements.
- Build cleanup reconciliation from persisted leases; TTL controller is a backstop, not the sole cleanup mechanism.

## Security and safety controls

1. Scrub sensitive data before branching into any test-visible environment; fail closed if scrub status is unknown.
2. Isolate browser runners as hostile workloads: no host mounts, no Docker socket, no privileged mode, restricted egress, ephemeral filesystem, and no direct database/control-plane credentials.
3. Treat screenshots, DOM snapshots, traces, console output, and prompts as potentially sensitive; minimize collection, redact, encrypt, authorize, and expire them.
4. Protect webhook ingress with signature validation and replay protection. Scope GitHub App permissions narrowly.
5. Gate automatic test-spec edits and all application-code patches through a reviewable branch/diff. Never automatically merge or suppress a confirmed product defect.
6. Keep provider key material out of workflow payloads, logs, Temporal history, browser process environment, and generated artifacts.
7. Add tenant-isolation, SSRF/egress, command-injection, secret-leakage, and cleanup tests before enabling untrusted PR execution.

## Phased implementation

### Phase 0 — Foundations
Single tenant; one GitHub event path; API + Temporal + PostgreSQL; manually configured test target; isolated Playwright worker; deterministic tests; basic artifacts and PR status. No autonomous code changes.

### Phase 1 — Safe multi-tenancy

**Status:** In progress. The running path has tenant-bound API principals, persisted tenant registry/principal lookup wired into auth and store setup, role-based write authorization, per-tenant stores, repository-mapped webhook routing with immutable numeric installation bindings, webhook secret rotation, lifecycle-triggered token-cache invalidation and active-run cancellation, and PostgreSQL RLS. Local Phase 1 artifacts include in-memory GitHub installation-binding/token-cache/HMAC helpers, a shared rate-limiter module and Valkey client package (`redis` 6.4.0) wired as an optional fail-closed API/webhook/run-create limiter, a Temporal fairness proposal, Chromium sandbox enforcement plus a Compose-attached seccomp profile with non-root/`shm_size` hardening, and staging/CI preparation. On 2026-12-25 the local PostgreSQL matrix passed 247 tests (235 passed, 0 failed, 12 skipped); the default matrix passed 247 tests (211 passed, 0 failed, 36 skipped); `npm run typecheck` passed. These results do not prove live Valkey behavior, multi-replica cutoffs, live GitHub App ingress, durable installation lifecycle state, hardened-container runtime behavior, egress denial, or external staging. Tenant membership is not yet durably runtime-managed, installation lifecycle/bindings are in-memory, tenants still share configured GitHub credentials/webhook secret, active-run concurrency remains process-local, Temporal remains single-tenant per API process, and external multi-tenant staging has not been validated. The Phase 1 exit gate remains open. See [`docs/current-stage.md`](docs/current-stage.md) for local evidence and [`docs/phase1-integration-sequence.md`](docs/phase1-integration-sequence.md) for dependency order and acceptance evidence.

**Workstreams:**

1. **Tenant registry and database isolation:** Replace static tenant definitions with persisted tenant and principal records. Keep the runtime database role non-superuser, non-owner, and `NOBYPASSRLS`; force RLS on tenant-scoped tables; set tenant context transaction-locally; and test cross-tenant reads and writes, including unset context.
2. **GitHub installation isolation:** Bind tenants to immutable installation and repository IDs. Use installation-scoped tokens, handle uninstall/suspension/removal, verify and deduplicate webhook deliveries, and keep credentials out of logs and workflow payloads. Decide whether Phase 1 supports one shared SaaS GitHub App only; defer customer-owned Apps and GHES unless required for launch.
3. **Shared admission and scheduling:** Move API, webhook, and active-run limits to shared coordination before scaling API replicas. Test exact limits across replicas. Evaluate Temporal tenant fairness against the selected hosting model and workload before making it a launch dependency.
4. **Runner and artifact boundary:** Keep database, coordination, and credential access out of runners. Validate non-root browser execution, restricted egress, artifact authorization, and short artifact retention in the target staging environment. Treat traces and screenshots as sensitive.
5. **External staging validation:** Exercise two tenants through the real GitHub App ingress and the deployed stack. Verify tenant isolation, installation/repository authorization, delivery replay behavior, shared limits, cancellation/revocation, and artifact access.

**Exit gate:** Do not start Phase 2 until two isolated tenants pass the staging checks above, the runtime role and RLS behavior are verified in the deployed database, and the staging evidence is recorded. Local Compose checks do not prove Kubernetes or microVM isolation.

**Not launch prerequisites by default:** BYOK/model gateway, customer-owned GitHub Apps, PostgreSQL branching, and ephemeral SUT provisioning. Add these only when a Phase 1 product requirement makes them necessary.

### Phase 2 — Ephemeral environments
Environment adapter interface; first supported preview topology; scrubbed CoW branch or synthetic test data; lease/TTL/reconciliation; migration and cleanup failure tests.

### Phase 3 — Impact and triage
AST/diff impact map, clean-room reproduction, structured classification, flaky quarantine with expiry/review, cost and reliability dashboards.

### Phase 4 — Bounded intelligence
Heuristic locator healing, then budgeted model fallback; provenance and confidence thresholds; mutation-based evaluation; human-reviewed spec write-back. Enable visual model only for proven cases.

### Phase 5 — Repair proposals
Coding agent works in isolated branch/workspace, receives minimized evidence, runs tests in fresh environment, and opens a draft PR. Human approval required for merge and policy changes.

### Open decisions before external staging

- Choose the initial cloud and verify runner isolation capabilities in that cloud. Do not assume nested virtualization or microVM support without a cluster-level test.
- Choose Temporal Cloud or self-hosted Temporal based on operational ownership, required fairness controls, and measured cost.
- Confirm whether Phase 1 launches with one shared SaaS GitHub App or also needs customer-owned Apps or GitHub Enterprise Server.
- Defer the database-branch provider decision until Phase 2 requirements and data-scrubbing behavior are validated.

## Key decisions and unresolved inputs

- Choose one initial cloud/Kubernetes target, database branching provider, and repository host; PDF lists alternatives but does not select validated providers.
- Define tenant scale, test volume, latency/cost targets, data classification, retention, and compliance scope before production sizing or control mapping.
- Validate claims such as sub-three-second branch creation, per-PR economics, model accuracy, and near-zero human involvement with workload-specific benchmarks; treat PDF figures as hypotheses.
- Compose sample in PDF is illustrative, not production-ready: it publishes stateful service ports, uses broad credentials, pins mutable image tags, and omits ingress/TLS, network policies, backups, observability, secret lifecycle, and cleanup controllers. Do not deploy as-is.

## Source omissions

The concise baseline above intentionally excludes the PDF's exhaustive product/vendor comparisons, asserted performance numbers, sample full Compose implementation, UI/frontend details, and Android runtime. The imported master blueprint below expands those target-state details; treat its vendor comparisons, figures, and Compose sample as hypotheses, not confirmed requirements or deployable configuration.

---

# Master Systems and Infrastructure Blueprint

**Status:** Imported detailed target-state blueprint, stored 2026-11-01. The concise architecture above remains the baseline and security caveats; this blueprint expands implementation internals, vendor mechanics, and proposed topology. Vendor performance, cost, and autonomy claims remain hypotheses until benchmarked (see "Key decisions and unresolved inputs").

## 1. System-Wide Infrastructural Topology (5-Plane Architecture)

To eliminate human intervention across environment setup, test authoring, selector maintenance, rate-limit management, and failure triage, the infrastructure is partitioned into five decoupled planes. Every plane can run locally on a single developer workstation via Docker Compose or scale horizontally across a multi-tenant Kubernetes cluster in CI.

| Plane | Core Components & Ingress | Key Mechanics & Stack | Primary Responsibility |
|---|---|---|---|
| Plane 1: Event Ingestion & Control | GitHub App Webhooks, CLI (`qa-agent`), IDE MCP, FastAPI / Bun + Effect + Hono, Temporal Cluster (:7233), Redis (:6379), Postgres Multi-Tenant RLS, Diff-Impact AST Agent | Durable workflow orchestration, event ingress, and pre-build PR impact gating. |
| Plane 2: Ephemeral SUT & CoW Data | Isolated K8s Namespaces per PR (`previewkit` / Railpack), Signadot/Okteto Mesh Divert | Copy-on-Write (CoW) DB Branching (<3s LSN fork via Neon/Xata/ZFS), Replication PII Masking, Native Creation SDK | Zero-collision preview environment provisioning and scrubbed data branching. |
| Plane 3: Pre-Warmed Runner Fleet | Pre-warmed K8s Pods (1 Test/Pod), Playwright `--isolated` RAM profiles, Xvfb | 400ms DOM MutationObserver quiet-wait, CDP `ax_tree` + DOM single-pass, `.playwright-cli/` RAM disk offloading | Parallel test execution, decoupled stream exploration, and hybrid DOM/AX perception. |
| Plane 4: Zero-Trust BYOK | LiteLLM-style Virtual Keys, KMS Envelope Encryption, Redis | 4-Tier Hierarchy: Tier 0 (Fast Path), Tier 1 (Heuristic Healer), Tier 2 (Pruned Text LLM), Tier 3 (Visual Grounding) | Key governance, rate limiting, provider failover, and token-cost-optimized cognitive routing. |
| Plane 5: Triage & Closed-Loop Repair | Clean-Room Reproducer, Claude Reviewer Pipeline, Coding-Agent MCP/CLI | Unsupervised ML performance clustering, 5-bucket defect classification, automated PR patching loop | Flakiness quarantine, zero-false-positive triage, and automated code/spec patching. |

## 2. Plane 1: Durable Control Plane & Pre-Provisioning Diff Gate

In conventional CI setups, every commit triggers a monolithic pipeline that builds containers and runs the full test suite, wasting compute and API tokens on irrelevant changes. Plane 1 eliminates unnecessary runs before provisioning a single container.

### 2.1 Core Control Plane Stack

Modeled on Autonoma's production architecture, the control plane is built as a strict monorepo (pnpm 10.x workspaces + Turborepo) or modular FastAPI control plane backed by four stateful services:

- **API & Concurrency Engine:** TypeScript running on Node.js 24 (ESM-only) and Bun, using Effect for structured concurrency and typed error recovery, and Hono + tRPC on port :4000 (with a React 19, Vite, TanStack Router, and Tailwind CSS v4 frontend on port :3000).
- **Multi-Tenant Database (PostgreSQL :5432):** Managed via Prisma with PostgreSQL Row-Level Security (RLS) policies enforcing tenant isolation across test plans, Application Graphs, element fingerprints, and encrypted BYOK credentials.
- **Distributed Coordination (Redis :6379):** Handles distributed locks for browser runner claims, pub/sub event streams from exploring agents, and sliding-window token-bucket counters for BYOK API keys.
- **Durable Workflow Engine (Temporal :7233, Web UI :8233):** Every pull request verification loop, exploration session, self-healing retry, and clean-room reproduction executes as a deterministic Temporal workflow. If a browser pod crashes or an upstream BYOK provider returns a transient HTTP 502/429, Temporal replays the state machine from the exact failed step rather than restarting the test suite.

### 2.2 Static AST Planner & Pre-Build Impact Analysis

To achieve zero human test authoring, the system treats the repository's source code as the specification:

1. **Codebase Static Analysis (@autonoma-ai/planner pattern):** A CLI/worker parses the repository's routing tables, UI components, and backend schemas directly. Because navigation routes are derived statically from source code ahead of time rather than inferred at runtime by a frontier LLM, the browsing agent already knows how to reach every page, slashing median verification costs to $0.50 per pull request (compared to $5.00 to $15.00 for standard frontier LLM PR reviews).
2. **Pre-Build Impact-Analysis Agent:** When a GitHub App webhook receives a `pull_request` or `push` event, the Impact-Analysis Agent compares the git diff against the App Graph (which tracks journey coverage across routes and components) and the frontmatter of every test spec. If the diff does not touch any code path linked to a test spec, nothing is built, deployed, or executed.
3. **Immutable Deletion Criterion:** Every generated test specification (stored as Markdown with YAML frontmatter or `.test.yaml`, organized one folder per feature) contains a slug, high-level steps, and an immutable description. If a developer's PR intentionally alters product behavior such that the test's description is no longer valid, the Impact-Analysis Agent uses that description as a deletion criterion—automatically deleting the obsolete test and generating a replacement spec from the new AST instead of asking a human to patch broken assertions.

## 3. Plane 2: Ephemeral SUT Provisioning & Copy-on-Write (CoW) Data Plane

Self-hosted Playwright suites fail in autonomous operation because frontend preview deployments (such as Vercel or Netlify) typically point to a shared staging database. When PR #47 runs a schema migration or mutates shared records, PR #52 fails with false-positive errors, and engineers are forced to maintain brittle URL injection scripts, protection-bypass headers, and manual SQL seed scripts.

Plane 2 collapses preview environment provisioning and database branching into an automated Environment Factory (previewkit/).

### 3.1 Ephemeral Compute & Service-Mesh Routing

Depending on stack size, Plane 2 supports two Kubernetes isolation topologies:

- **Full-Stack Namespace Isolation (Autonoma previewkit Pattern):** Guided by a `.preview.yaml` configuration and `RAILPACK_APP_DIR` subdirectory entry points, the platform builds and deploys the customer's full application stack into a network-isolated Kubernetes namespace per PR, governed by a strict Time-To-Live (TTL) and automatically destroyed on PR merge or close.
- **Differential Namespace / Mesh Divert (Signadot / Okteto Pattern for Large Microservices):** When duplicating 50+ microservices per PR is cost-prohibitive, Plane 2 deploys only the services modified in the PR into the ephemeral namespace while routing all unchanged dependencies to a shared baseline cluster. Request isolation is maintained by injecting an ephemeral routing key header that propagates across HTTP/gRPC calls, shared message brokers (via queue splitting on Kafka, RabbitMQ, SQS, Pub/Sub, and NATS), and Temporal workflow routing keys, alongside ephemeral S3 provider branches.

### 3.2 Copy-on-Write (CoW) Database Branching & Anonymization

Instead of restoring full RDS snapshots (which copy data over the network and scale linearly with volume size) or sharing a staging database, Plane 2 implements Copy-on-Write (CoW) Database Branching (using storage-compute separation architectures like Neon or Xata, or local ZFS/OverlayFS volumes):

| Database Preview Strategy | Provisioning Latency | Storage & Compute Cost | Isolation & Schema Migration Safety |
|---|---|---|---|
| Shared Staging Database | 0s (pre-existing) | Lowest | Fails at scale: One PR's `ALTER TABLE` or `DELETE` breaks concurrent PRs and AI agents. |
| Full-Copy Instance / RDS Snapshot | Minutes to hours (scales with DB size) | High (full instance + duplicate storage per PR) | High isolation, but too slow and expensive for per-PR agent loops. |
| Copy-on-Write (CoW) Branching (Selected) | ~3 seconds (zero data movement) | Minimal (shares unchanged pages; stores only delta bytes) | Complete isolation: Supports destructive queries, risky `NOT NULL` migrations, and time-travel LSN forks. |

Key data-plane engineering mechanics include:

1. **Sub-3-Second LSN / Timestamp Forking:** When a PR opens or synchronizes, the orchestrator creates a database branch (`preview/pr-{number}-{branch_name}`) directly from the parent branch's current head or a specific Log Sequence Number (LSN) / timestamp. Because storage and compute are separated and underlying storage pages use Copy-on-Write pointers, the branch returns in roughly 3 seconds without copying data.
2. **Replication-Stream PII Anonymization (Compliance Gate):** To comply with HIPAA, GDPR, SOC 2, NIST SP 800-53 Rev. 5, and OWASP DevSecOps guidelines, test environments must never expose production Personally Identifiable Information (PII) or Protected Health Information (PHI) to developers or third-party BYOK LLMs. Following Xata's architecture, Plane 2 anonymizes sensitive columns during the replication stream into the staging parent branch so that every child CoW branch automatically inherits scrubbed, realistic production-scale data.
3. **Collision-Free Parallelism via Native Creation SDK:** Even within an isolated PR database branch, running 200 Playwright tests in parallel will cause state collisions if multiple tests mutate the same user or organization. Rather than maintaining static SQL seed files or relying on database graph introspection, the Planner generates database-state setup endpoints and an SDK that calls the application's own native creation functions to provision a fresh organization and test user before each individual test starts, paired with a pre-authenticated Playwright `storageState` JSON token (cutting login execution time by 80%).

## 4. Plane 3: Pre-Warmed Browser Fleet & Low-Level Perception Engine

To achieve 5-to-15-minute maximum wall-clock execution across hundreds of tests while eliminating the 96% LLM deliberation bottleneck, Plane 3 combines pre-warmed Kubernetes container scheduling with decoupled event-stream exploration and disk-offloaded hybrid perception.

### 4.1 Pre-Warmed Kubernetes Runner Fleet & Android Runtime Resolution

- **100% Parallel Pre-Warmed Containers:** Modeled on QA Wolf's Kubernetes infrastructure, every test in a suite executes in its own isolated, pre-warmed container so startup latency is eliminated and cross-test browser state contamination is impossible.
- **Isolated Profiles (`--isolated`):** By default, Playwright's persistent browser profile locks the `--user-data-dir` to a single browser instance, causing parallel workers in a workspace to crash on profile lock conflicts. Every runner container launches Chromium, Firefox, or WebKit with `--isolated` (holding the profile in memory, optionally seeded from `--storage-state`). Furthermore, when running locally on macOS or Linux desktops in `--headed` mode for debugging, the runner suppresses Chromium window focus-stealing by default.
- **Patented Multi-Actor Run Rules & Dynamic Mobile Emulators:** For complex workflows spanning multiple simultaneous users, devices, email inboxes (e.g., Mailosaur or built-in test inboxes), SMS, and canvas drag-and-drop interactions, an orchestration coordinator sequences cross-container dependencies. For mobile E2E suites (Playwright + Appium across iOS simulators and Android emulators targeting native React Native, Expo, or Flutter build artifacts), rather than pre-provisioning static emulator VMs for every OS/device permutation, the on-prem/cloud runner pool resolves device and OS combinations dynamically at runtime.

### 4.2 Decoupled Exploration Pipeline (Solving the 96% LLM Latency Bottleneck)

When the system must explore a newly built feature or map an uncached application, naive agents execute a synchronous Observe -> Think -> Act -> Write Test loop. Profiling by QA Wolf demonstrated that in such synchronous agents, browser navigation and observation take only 4% of session runtime while LLM "thinking" consumes 96%, with 74% of post-click turns wasted waiting for pages to settle.

Plane 3 eliminates this bottleneck through three architectural mechanisms:

1. **Non-Authoring Explorer Agent + Two Parallel Background Pipelines:** The computer-use browser agent never authors test code. Guided by modular, on-demand human-readable skills (outline-exploration-tips, outline-management-tips, outline-discovery-exploration, outline-guided-mapping), it navigates the browser and emits a continuous, non-blocking event stream (actions, observed DOM changes, URLs, screenshots, and timing) to two parallel background consumers:
   - **Outline Pipeline:** Batches incoming events into Arrange-Act-Assert (AAA) test outlines, periodically purges duplicate or low-value flows, and feeds coverage gaps back to the explorer.
   - **World Model Pipeline:** Synthesizes a per-page action state model and a directed graph of page transitions, compiling them into TypeScript Page Objects via `@qawolf/pom` (an ESM-only Node.js ≥ 22 library using `@qawolf/flows` and `EntryPointPageObject` to construct sibling page objects by class or name).
2. **Two-Phased Goal-Directed Traversal & Anti-Hallucination Rules:** The explorer runs Phase 1 (Breadth)—clicking into every top-level section to populate a "return to" queue—followed by Phase 2 (Depth) to flesh out ~200 test cases. Prompt policies strictly enforce: (a) clicking into sections rather than hovering, (b) navigating only discovered links (via an explicit URL navigation rules block to prevent hallucinated 404 URLs), (c) stall detection to switch strategies if several loops pass without new flows, and (d) filtering out non-interactive banner checks and "navigation-as-a-test" flows.
3. **Quiet-Wait Synchronization & Batching (74% to 10% Wait Reduction):** By batching flow creation, giving background cleanup processes direct shell access for file writes, reusing unchanged screenshots, and replacing fixed sleeps with Stagehand's `waitForDomNetworkQuiet` (actService.ts) and `STAGEHAND_FACADE_QUIET_WAIT` heuristic—where any `page.waitForTimeout(ms)` longer than 400 ms resolves immediately once the main document loads and experiences 400 ms with zero DOM mutations—wasted post-click wait turns drop from 74% to 10%.

### 4.3 Hybrid DOM-AX Perception & Disk-Offloaded Context Compression

To give models structural accuracy without blowing up context windows, Plane 3 combines Stagehand v4's Hybrid Snapshot and Browser Use's CDP Serialization with Microsoft's `@playwright/cli` Disk Offloading:

- **Parallel CDP Tree Fetching & Single-Pass Attribute Extraction:** Via Chrome DevTools Protocol (CDP), the runner's DomService (`get_serialized_dom_tree` / `_get_all_trees`) fetches the raw DOM tree and the Accessibility Tree (`ax_tree`) in parallel, guarded by a DOMWatchdog timeout monitor. Using modular snapshot utilities (`core/snapshot-dom-tree-utils`, `core/snapshot-focus-selectors-utils`, `core/snapshot-frame-merge`, `core/snapshot-tree-format-utils`, `core/snapshot-xpath-utils`) with Unicode normalization, the engine merges both trees and extracts `id`, `data-testid`, and `class` attributes during the existing DOM traversal in O(1) time per element (0.06 to 0.93 seconds for pages with ~110 interactive elements).
- **Cross-Site Iframe Target Preservation:** Because Chrome runs each cross-site iframe as a separate CDP target, disabling `Target.setAutoAttach` during preflight action checks causes cross-site iframes loaded after a click to vanish from `page.snapshot(include_iframes=True)`. Plane 3 keeps `Target.setAutoAttach` persistently enabled across preflight and post-navigation frames.
- **4x Token Reduction via Disk Serialization (27,000 vs. 114,000 Tokens):** Streaming full accessibility snapshots inline on every MCP tool call consumes ~114,000 tokens per task (even though a single pruned snapshot is ~200–400 tokens and the 24-tool MCP schema is ~3,402 tokens, multi-turn inline accumulation plus base64 screenshots exhausts the context window). Instead, Plane 3 writes compact YAML snapshots with short element references (`e21`, `e35`) and PNG screenshots directly to `.playwright-cli/` on an in-memory RAM disk, returning only a one-line file path to the agent and reducing token consumption to ~27,000 tokens per task.

## 5. Plane 4: Zero-Trust BYOK AI Gateway & 4-Tier Cognitive Router

When operating a BYOK architecture across parallel browser runners, two critical vulnerabilities emerge: security exposure (untrusted browser runners executing `browser_run_code_unsafe`, which is Remote Code Execution equivalent, could exfiltrate raw user API keys) and rate-limit cascades (50 parallel runners hitting a user's Tier-1 OpenAI or Anthropic key simultaneously will trigger HTTP 429 failures).

### 5.1 Virtual Key Governance & KMS Envelope Encryption

Modeled on LiteLLM Proxy and enterprise AI gateways, runner containers never receive raw provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`):

1. **Team & User Virtual Keys:** When a user or organization onboards their BYOK credentials (including fine-tuned or provider-specific models), the keys are encrypted at rest and mapped to internal Virtual Keys scoped to a `user_id`, `team_id`, and `team_member_permissions` policy.
2. **TPM/RPM Rate Limiting & Budget Enforcement:** At the team and virtual-key level, the gateway enforces configurable `max_budget`, Tokens Per Minute (TPM), and Requests Per Minute (RPM) ceilings. Each test run is also bounded by a strict per-run and per-engineer-month token budget cap.
3. **Multi-Provider & Local LAN Failover:** Through a unified protocol boundary (such as the Vercel AI SDK or OpenAI-compatible proxy), teams can swap or chain foundational models—Anthropic Claude (Haiku 4.5, Sonnet 4.6, Opus 5), OpenAI GPT, Google Gemini, Groq, OpenRouter, or a LAN-isolated local model server—without modifying a single line of Playwright integration code.

### 5.2 The 4-Tier Cognitive & Visual Routing Hierarchy

To minimize BYOK spend and latency, the gateway routes every test operation to the lowest-cost execution tier capable of resolving it:

| Execution Tier | Trigger Condition | Underlying Engine / Model | Latency | BYOK Token Cost |
|---|---|---|---|---|
| Tier 0: Deterministic Fast Path | Cached ACTION locator (`[data-testid]`, `#id`, ARIA role) and VERIFY (`js:`) exist and resolve | Native compiled Playwright TypeScript (`.yaml.spec.ts`), 12x faster than click-simulation | <1.0 second | 0 tokens ($0.00) |
| Tier 1: Probabilistic Heuristic Healer | Primary cached locator throws `SelectorNotFound` / `TimeoutError`, but DOM structure is similar | Local probabilistic expert system scoring 6 weighted fallback signals (ActCache + DOM fingerprint) | <100 ms | 0 tokens ($0.00) |
| Tier 2: Pruned DOM/AX Text LLM | Uncached DRAFT statement or Tier-1 heuristic score falls below confidence threshold | Fast text LLM (Gemini Flash, Haiku 4.5, Groq) reading disk-backed `.playwright-cli/` YAML (`e21` refs) | ~2–5 seconds | ~200–400 tokens per snapshot |
| Tier 3: Multimodal Visual Grounding | Canvas/WebGL UI, Shadow DOM, dynamic layout, or ambiguous DOM candidates | `@autonoma/visual-ai` (Moondream, UI-TARS, Qwen3-VL, Gemini) + Browser Use index overlays | ~5–10 seconds | Vision tokens (~$0.50 median/PR) |

- **Mutation-Based Vision Benchmarking (No LLM Judge):** Following Autonoma's evaluation methodology, Tier-3 vision models (UI-TARS, Qwen3-VL, Moondream, Gemini) are benchmarked inside a training gym using mutation-based ground truth—comparing model action selection on healthy UI states against deliberately mutated/broken UI states—so model accuracy is verified deterministically without paying for an LLM judge.

## 6. Plane 5: Transpilation, Two-Stage Self-Healing & Clean-Room Triage

The final plane closes the loop between test execution, self-healing maintenance, and autonomous code repair so human engineers never have to babysit flaky suites or manually file bug tickets.

### 6.1 Declarative YAML-to-Playwright Transpilation (`*.test.yaml` to `*.yaml.spec.ts`)

Rather than locking tests inside a proprietary SaaS database (like legacy low-code platforms), all test specifications live as human-readable `.test.yaml` files in git (up to 1 MB per file, discovered via `**/*.test.yaml`) and are compiled by a transpiler into standalone sibling Playwright TypeScript files (`*.yaml.spec.ts`) that run with zero runtime YAML dependency.

1. **DRAFT to ACTION Enrichment:** Coding agents or the AST Planner author initial steps as DRAFT statements containing only an intent key (e.g., `intent: Click the login button`). On the first run, the shiplightai fixture resolves the DRAFT via the BYOK agent (~5–10s) and enriches the YAML file in-place into an ACTION statement (or STEP for multi-action macros) containing the intent, the named action (`click`, `input_text`, `select_dropdown_option`, `go_to_url`), and a deterministic cache (locator or xpath) that replays in <1 second.
2. **Prioritized Stable Selector Generation:** During enrichment, the snapshot module generates selectors in Stagehand's strict stability priority order:
   - Priority 1: `[data-testid="value"]` (highest resilience).
   - Priority 2: `#id` (validated unique in document).
   - Priority 3: Playwright ARIA role locator (`getByRole('button', { name: '...' })`).
   - Priority 4: Unique CSS class combination (`.class1.class2`).
   - Priority 5: Structural xpath fallback.
3. **Dual-Mode Assertions (VERIFY + `js:` Cache + Jev Semantic Flex):** Every VERIFY statement stores both a natural-language assertion and a compiled Playwright `js:` cache (e.g., `await expect(page.getByRole('button', { name: 'ABC' })).toBeVisible({ timeout: 2000 })`). The runner executes `js:` first in <1s; if `js:` fails because an AI-powered app or dynamic UI altered phrasing or routing, it falls back to semantic assertions (combining QA Wolf's Jev and mabl's GenAI Assertions) to verify whether user intent was fulfilled without brittle string matching.
4. **Deterministic Reconciliation on Remap:** When an application is re-mapped after new feature releases, conventional deterministic matching code (never an LLM) reconciles newly discovered flows against existing coverage across three durable states—Published (retaining historical logs), Draft (new behavior), and Rejected (explicitly excluded by cleanup rules)—preventing previously rejected noise from resurrecting.

### 6.2 Two-Stage Multi-Signal Self-Healing & Git Write-Back

When a UI refactor breaks a cached locator during a <1s deterministic replay, the runtime executes a two-stage healing sequence before failing the step:

- **Stage 1 — Local Probabilistic Expert System (<100ms, 0 Tokens):** Modeled on mabl's probabilistic expert system and Endtest/Momentic's multi-signal fallback workflow, the runner scores candidate elements on the page against the target element's historical profile across six weighted signals:

  `S_candidate = w1*S_attr + w2*S_aria + w3*S_text + w4*S_dom + w5*S_visual + w6*S_history`

  where `S_attr` evaluates id, name, type, value, title, placeholder, and `data-*` attributes; `S_aria` evaluates ARIA roles, labels, and alt text; `S_text` evaluates visible on-screen text and adjacent label copy (e.g., matching a button renamed from "Submit" to "Send" or "Purchase"); `S_dom` evaluates parent-child container structure and sibling nodes; `S_visual` evaluates bounding-box coordinates, size, color, and viewport position; and `S_history` evaluates prior successful selector permutations.
- **Stage 2 — BYOK Multimodal & Visual Assist Fallback (~5–10s):** If the local probabilistic score falls below the confidence threshold, the runner invokes Tier 2 / Tier 3 BYOK models using the preserved intent field alongside three-level semantic computer vision (Visual Assist—interpreting semantic element identity, layout context, and dynamic personalization rather than raw pixel diffs).
- **Permanent Git Write-Back:** Once healed, the runtime automatically patches the broken step in memory to complete the run and commits the updated `locator:` or `js:` cache directly back to the `.test.yaml` file in version control so the repair appears as a clean, reviewable git diff.

### 6.3 Unsupervised Anomaly Detection, Clean-Room Reproduction & Closed-Loop Repair

To ensure humans are never paged for false positives or flaky infrastructure, Plane 5 enforces four automated verification gates:

1. **Unsupervised ML Performance & Visual Anomaly Detection:** Running alongside functional assertions, unsupervised machine learning clustering models track page load latencies and test step execution durations across historical runs, acting as an early-warning canary that flags performance regressions and timing anomalies before hard functional assertions fail.
2. **Clean-Room Defect Reproduction (Momentic Mo Pattern):** Whenever an exploratory agent or regression test encounters a failure, the orchestrator never reports the bug immediately. It automatically spawns a clean, isolated browser session (`--isolated`) against a freshly provisioned tenant state and replays the exact reproduction steps from scratch. If the clean-room run passes (or passes on retry), the test is automatically flagged as flaky in CTRF/JUnit XML reports and moved to quarantine so it cannot block CI merge gates.
3. **Full-Stack 5-Bucket Classification & Deduplicated PR Reporting:** If the failure reproduces deterministically in the clean room, Autonoma's Reporter/Reviewer Agent inspects the video recording, failure screenshot, Playwright trace, browser console/network logs, Kubernetes pod logs, environment variables, and the PR's git diff. It folds duplicate failures across the suite into a single deduplicated report (whose length scales with the number of distinct root-cause defects rather than total test count) and classifies every outcome into one of five structured buckets:
   - Pass
   - Client Bug (pinpointing the exact suspect line of application code in the PR diff)
   - Scenario Failure (missing test data)
   - Environment Failure (infrastructure or deployment crash)
   - Outdated Test (triggers spec deletion/regeneration)
4. **Autonomous Coding-Agent Loop Closure (CLI Skills + Reviewer Agent):** To close the loop without human intervention, the platform exposes two developer-loop interfaces:
   - **Coding-Agent CLI Skill (SKILL.md) & MCP Server:** Running `playwright-cli install --skills` (or your custom `qa-agent install --skills`) copies a compact SKILL.md file into the repository workspace. Coding agents like Claude Code, Cursor, Codex, and Devin invoke the test runner via CLI or local stdio / HTTP MCP (`https://.../api/mcp`), receive the structured failure bundle (failed step, screenshot path, trace path, and exact suspect code line), and patch their own application code before the PR is ever merged.
   - **Isolated Auto-Reliability Reviewer Pipeline:** For production or post-merge regressions, an isolated reviewer agent paired with Claude automatically investigates the failure classification, authors a candidate code or test fix on a branch, verifies the fix against an ephemeral CoW database preview environment, and presents a green, pre-verified pull request ready for merge.

## 7. Complete Production docker-compose.yml & Runtime Configuration Blueprint

Below is the consolidated infrastructure configuration to stand up the entire 5-plane architecture locally or on a self-hosted cloud VM, integrating PostgreSQL (RLS), Redis, Temporal, the BYOK Virtual-Key Proxy, Copy-on-Write Preview Orchestration, and the Pre-Warmed Playwright Runner Pool:

```yaml
version: "3.9"
services:
  # PLANE 1: Multi-Tenant State Store (RLS)
  postgres:
    image: postgres:16-alpine
    ports:
      - "5432:5432"
    environment:
      POSTGRES_USER: qa_admin
      POSTGRES_PASSWORD: ${DB_PASSWORD}
      POSTGRES_DB: qa_control_plane
    volumes:
      - pg_data:/var/lib/postgresql/data

  # PLANE 1 & 4: Distributed Locks, Warm-Pool Claims & BYOK Rate-Limit Buckets
  redis:
    image: redis:7.4-alpine
    ports:
      - "6379:6379"
    command: ["redis-server", "--appendonly", "yes"]

  # PLANE 1: Durable Agent & Clean-Room Workflow Orchestrator
  temporal:
    image: temporalio/auto-setup:1.25
    ports:
      - "7233:7233"
      - "8233:8233"
    environment:
      - DB=postgresql
      - DB_PORT=5432
      - POSTGRES_USER=qa_admin
      - POSTGRES_PWD=${DB_PASSWORD}
      - POSTGRES_SEEDS=postgres
    depends_on:
      - postgres

  # PLANE 4: Zero-Trust BYOK AI Gateway (Virtual Keys, TPM/RPM Limits, Failover)
  byok-gateway:
    image: ghcr.io/berriai/litellm:main-latest
    ports:
      - "4001:4000"
    environment:
      DATABASE_URL: postgresql://qa_admin:${DB_PASSWORD}@postgres:5432/qa_control_plane
      REDIS_HOST: redis
      REDIS_PORT: 6379
      LITELLM_MASTER_KEY: ${BYOK_GATEWAY_MASTER_KEY}
    volumes:
      - ./config/byok_router_config.yaml:/app/config.yaml
    command: ["--config", "/app/config.yaml", "--port", "4000"]
    depends_on:
      - postgres
      - redis

  # PLANE 1 & 2: Control Plane API, AST Diff Planner & Ephemeral CoW Preview Factory
  control-plane:
    build:
      context: .
      dockerfile: apps/control-plane/Dockerfile
    ports:
      - "4000:4000"
      - "3000:3000"
    environment:
      NODE_ENV: production
      DATABASE_URL: postgresql://qa_admin:${DB_PASSWORD}@postgres:5432/qa_control_plane
      REDIS_URL: redis://redis:6379
      TEMPORAL_ADDRESS: temporal:7233
      BYOK_GATEWAY_URL: http://byok-gateway:4000/v1
      NEON_API_KEY: ${NEON_API_KEY}
      NEON_PROJECT_ID: ${NEON_PROJECT_ID}
    depends_on:
      - temporal
      - byok-gateway

  # PLANE 3 & 5: Pre-Warmed Isolated Playwright Runner + Hybrid DOM/AX Disk Snapshotter
  runner-warm-pool:
    build:
      context: .
      dockerfile: packages/engine-web/Dockerfile
    deploy:
      replicas: 8
      resources:
        limits:
          cpus: "2.0"
          memory: 4G
        reservations:
          cpus: "2.0"
          memory: 4G
    shm_size: "2gb"
    environment:
      TEMPORAL_ADDRESS: temporal:7233
      REDIS_URL: redis://redis:6379
      BYOK_GATEWAY_URL: http://byok-gateway:4000/v1
      PLAYWRIGHT_CLI_WORKSPACE: /mnt/ramdisk/.playwright-cli
      STAGEHAND_FACADE_QUIET_WAIT: "true"
    tmpfs:
      # In-memory RAM disk for <1ms YAML snapshot (`e21` refs) and PNG writes (~27K token CLI pattern)
      - /mnt/ramdisk:rw,noexec,nosuid,size=1g
    depends_on:
      - temporal
      - byok-gateway

volumes:
  pg_data:
```

## Imported blueprint caveats

- The Compose block above is a target-state illustration. It publishes stateful ports, uses a bootstrap database superuser for multiple services, pins mutable image tags (`main-latest`, `1.25`), and omits TLS, network policies, backups, resource quotas for most services, secret lifecycle, observability, and cleanup controllers. Do not deploy as-is.
- Performance, cost, token-reduction, and autonomy figures are vendor-derived hypotheses. Validate against this repository's workloads before treating them as SLOs or architectural constraints.
- Provider/model names, APIs, and product capabilities change. Re-check integration details before implementation.
