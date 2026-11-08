# Graph Report - agn-1  (2026-11-01)

## Corpus Check
- 28 files · ~30,274 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 7 file(s) not represented in the graph (top: (none) 2, .css 2, .example 1)

## Summary
- 457 nodes · 651 edges · 30 communities (17 shown, 13 thin omitted)
- Extraction: 95% EXTRACTED · 5% INFERRED · 0% AMBIGUOUS · INFERRED: 32 edges (avg confidence: 0.87)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Plane 4: Model Gateway
- github.test.js
- Local End-to-End Slice
- Agnos — Current Stage Report
- fixture
- GitHub PR Webhook Ingress
- postgres-store.test.js
- api
- initConsole
- worker.js
- 5. Component deep dive
- package.json
- AI Exploration and Healing
- AST Impact Planning
- CoW Databases and PII Scrub Pipeline
- Durable Object Storage
- Durable Queue and Reconciliation
- GitHub App Registration and Installation Flow
- KMS/BYOK Gateway
- Kubernetes Preview Factory
- PostgreSQL Production Operations
- Redis
- Repair Proposals
- Temporal
- server.js
- Control API
- Per-Run Evidence Capture
- PostgreSQL Run Store
- Deterministic Smoke Test
- Worker Origin Blocking

## God Nodes (most connected - your core abstractions)
1. `initConsole()` - 29 edges
2. `Agnos — Current Stage Report` - 18 edges
3. `api` - 14 edges
4. `Control API` - 14 edges
5. `renderRun()` - 12 edges
6. `environment` - 12 edges
7. `worker` - 11 edges
8. `5. Component deep dive` - 10 edges
9. `fixture` - 10 edges
10. `scripts` - 9 edges

## Surprising Connections (you probably didn't know these)
- `Dockerfiles` --references--> `node()`  [INFERRED]
  docs/current-stage.md → public/console.js
- `Commit status` --references--> `reportRun()`  [INFERRED]
  docs/current-stage.md → src/github.js
- `13.2 Code-level debt` --references--> `error()`  [INFERRED]
  docs/current-stage.md → test/postgres-store.test.js
- `7.3 Failure path` --references--> `error()`  [INFERRED]
  docs/current-stage.md → test/postgres-store.test.js
- `Public vs internal fields` --references--> `error()`  [INFERRED]
  docs/current-stage.md → test/postgres-store.test.js

## Import Cycles
- None detected.

## Hyperedges (group relationships)
- **Architecture Target State** — repo::readme_architecture_md, repo::readme_temporal, repo::readme_redis, repo::readme_ast_impact_planning, repo::readme_kubernetes_preview_factory, repo::readme_cow_databases_pii_scrub, repo::readme_kms_byok_gateway, repo::readme_durable_object_storage, repo::readme_durable_queue, repo::readme_ai_exploration_healing, repo::readme_repair_proposals, repo::readme_production_operations, repo::readme_github_app_registration [EXTRACTED 1.00]
- **Core Data Model and Trust Boundaries** — repo::architecture_tenant, repo::architecture_testspec, repo::architecture_run, repo::architecture_testattempt, repo::architecture_environmentlease, repo::architecture_credentialreference, repo::architecture_auditevent [EXTRACTED 1.00]
- **Five-Plane Platform Architecture** — repo::architecture_control_plane_ingestion, repo::architecture_ephemeral_sut_data, repo::architecture_browser_execution, repo::architecture_model_gateway, repo::architecture_triage_repair [EXTRACTED 1.00]
- **Local End-to-End Run Flow** — repo::readme_local_end_to_end_slice, repo::readme_fixture_service, repo::readme_worker_service, repo::readme_control_api, repo::readme_runs_endpoint, repo::readme_jsonl_run_store, repo::readme_evidence_capture, repo::readme_artifact_download_endpoint [EXTRACTED 1.00]
- **Primary Run Lifecycle Flow** — repo::architecture_github_app_webhooks, repo::architecture_temporal, repo::architecture_diff_impact_planner, repo::architecture_environment_factory, repo::architecture_playwright_runner_pool, repo::architecture_clean_room_triage, repo::architecture_pr_reporter [EXTRACTED 1.00]
- **Security Hardening Baseline** — repo::readme_bearer_auth, repo::readme_security_headers, repo::readme_bounded_json_bodies, repo::readme_loopback_binding, repo::readme_fixed_smoke_suite_input, repo::readme_artifact_allowlist, repo::readme_worker_origin_blocking, repo::readme_production_guard [EXTRACTED 1.00]

## Communities (30 total, 13 thin omitted)

### Community 0 - "Plane 4: Model Gateway"
Cohesion: 0.07
Nodes (42): Autonomous AI QA Platform, arch.pdf Source Architecture Document, Traces, Screenshots and Reports, AuditEvent, Plane 3: Browser Execution, Clean-Room Reproducer and Classifier, Control Plane API, Plane 1: Control and Ingestion (+34 more)

### Community 1 - "github.test.js"
Cohesion: 0.16
Nodes (13): base64url(), createGitHubApp(), appJwt(), createCommitStatus(), githubFetch(), installationToken(), reportRun(), LOCAL_HOSTS (+5 more)

### Community 2 - "Local End-to-End Slice"
Cohesion: 0.28
Nodes (8): Chromium Browser Dependency, Docker Compose Stack, API_TOKEN and WORKER_TOKEN Secrets, Local End-to-End Slice, Node.js 22+ Runtime Requirement, Playwright Browser Worker, POSTGRES_PASSWORD, Worker Service

### Community 3 - "Agnos — Current Stage Report"
Cohesion: 0.04
Nodes (45): 10.1 Five planes, 10.2 Phase 0 checklist, 10.3 Architecture sections not implemented, 10. Alignment with target architecture, 11. Key design decisions and rationale, 12.1 Native local mode (JSONL), 12.2 PostgreSQL mode, 12.3 Compose mode (+37 more)

### Community 4 - "fixture"
Cohesion: 0.06
Nodes (34): internal, POSTGRES_DB, POSTGRES_PASSWORD, POSTGRES_USER, cap_drop, command, image, networks (+26 more)

### Community 5 - "GitHub PR Webhook Ingress"
Cohesion: 0.20
Nodes (5): GitHub App Commit-Status Reporting, GitHub PR Webhook Ingress, GITHUB_WEBHOOK_SECRET, Planned Schema Fields (idempotency_key, workflow_id, environment_lease, cost_budget_cents), PUBLIC_BASE_URL

### Community 6 - "postgres-store.test.js"
Cohesion: 0.08
Nodes (15): pg, pool, url, pool, url, ensureAppRole(), identifier(), literal() (+7 more)

### Community 7 - "api"
Cohesion: 0.05
Nodes (45): build, cap_drop, command, depends_on, env_file, environment, networks, ports (+37 more)

### Community 8 - "initConsole"
Cohesion: 0.13
Nodes (36): initLanding(), renderSession(), initLogin(), initConsole(), announce(), call(), connect(), downloadArtifact() (+28 more)

### Community 9 - "worker.js"
Cohesion: 0.15
Nodes (10): port, server, artifactDir, authorized(), bodyJson(), port, pruneArtifacts(), retention (+2 more)

### Community 10 - "5. Component deep dive"
Cohesion: 0.06
Nodes (35): 13.1 Highest-priority work, 13.2 Code-level debt, 13. Risk and technical-debt register, 5.2 GitHub webhook ingress, 5.3 Worker (`src/worker.js`), 5.4 Artifact retrieval, 5.5 GitHub App integration (`src/github.js`), 5.6 Persistence (+27 more)

### Community 11 - "package.json"
Cohesion: 0.09
Nodes (19): dependencies, pg, @playwright/test, engines, node, name, private, scripts (+11 more)

### Community 25 - "server.js"
Cohesion: 0.07
Nodes (30): 5.1 API server (`src/server.js`), Boot restore, List semantics, Public vs internal fields, Routes, Run creation and execution, createDispatcher(), executeRun() (+22 more)

### Community 28 - "Control API"
Cohesion: 0.25
Nodes (5): Control API, Local Append-Only JSONL Run Store, GET /runs/<run-id>, POST /runs, Fixed smoke Suite

### Community 30 - "Per-Run Evidence Capture"
Cohesion: 0.29
Nodes (5): GET /runs/<run-id>/artifacts/<name>, ARTIFACT_RETENTION_RUNS Retention Pruning, Per-Run Evidence Capture, Failure Screenshot, Playwright Trace

### Community 31 - "PostgreSQL Run Store"
Cohesion: 0.29
Nodes (5): npm run db:init, db/schema.sql, PostgreSQL Run Store, Tenant Column, TEST_DATABASE_URL

### Community 33 - "Deterministic Smoke Test"
Cohesion: 0.50
Nodes (4): Deterministic Smoke Test, Local Fixture Service, SUT_BASE_URL, npm run test:browser

## Knowledge Gaps
- **186 isolated node(s):** `name`, `version`, `private`, `type`, `node` (+181 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 231 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **13 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `5. Component deep dive` connect `5. Component deep dive` to `server.js`, `Agnos — Current Stage Report`?**
  _High betweenness centrality (0.160) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `initConsole()` (e.g. with `launch()` and `refresh()`) actually correct?**
  _`initConsole()` has 2 INFERRED edges - model-reasoned connections that need verification._
- **What connects `name`, `version`, `private` to the rest of the system?**
  _186 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `Plane 4: Model Gateway` be split into smaller, more focused modules?**
  _Cohesion score 0.06966618287373004 - nodes in this community are weakly interconnected._
- **Why does `Agnos — Current Stage Report` connect `Agnos — Current Stage Report` to `5. Component deep dive`?**
  _High betweenness centrality (0.108) - this node is a cross-community bridge._
- **Should `Agnos — Current Stage Report` be split into smaller, more focused modules?**
  _Cohesion score 0.043478260869565216 - nodes in this community are weakly interconnected._
- **Why does `5.1 API server (`src/server.js`)` connect `server.js` to `5. Component deep dive`?**
  _High betweenness centrality (0.101) - this node is a cross-community bridge._