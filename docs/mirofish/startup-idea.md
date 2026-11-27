# Agnos — Startup Idea Brief

**Working name:** Agnos
**Category:** Autonomous AI quality assurance (QA) for software teams
**One-line thesis:** Agnos runs your end-to-end tests autonomously, heals what breaks, and proves every result with evidence — while your model keys, source code, and test data never leave your trust boundary.

**Document purpose:** This brief is written as seed material for a multi-agent market simulation. It states the idea, the market, the product, the business model, the risks, and the claims we want tested. It is deliberately opinionated. Disagreement is the point.

**Status:** Working prototype (late Phase 0). Not production-ready. No external funding raised. No customers yet.

---

## 1. Executive summary

Software teams are shipping more code than ever because AI assistants write a large share of it. Quality assurance has not scaled with that throughput. End-to-end (E2E) test suites are expensive to write, slow to run, brittle in the face of UI change, and opaque when they fail. Most teams respond by testing less, or by hiring a managed QA vendor that writes and maintains tests for them at a significant retainer.

Agnos is an autonomous QA platform built around three convictions:

1. **Execution must be deterministic; intelligence must be optional.** A browser test should replay in under a second when it can, and invoke a language model only when the deterministic path cannot resolve an action. Most "AI testing" products invert this and pay model latency and token cost on every step.
2. **Bring-your-own-key (BYOK) is a trust architecture, not a billing feature.** Regulated and security-conscious organizations will not hand raw model provider credentials to a QA vendor, and they will not let an autonomous agent run arbitrary browser code against their staging environment without a control plane they own. Agnos encrypts tenant keys, issues scoped virtual keys, enforces budgets and provider allowlists, and never passes provider credentials into browser runners.
3. **A test result is only as good as its evidence.** Every run produces a trace, screenshot, structured page facts, console and network errors, and a reproducible step log, tied to a commit and an environment lease. Repair proposals are generated only from that evidence and always require human review.

The long-term product is a five-plane system: a durable control plane, ephemeral test environments with copy-on-write data, a pre-warmed browser fleet, a zero-trust BYOK model gateway, and a triage and repair plane. The current prototype implements the control plane, a worker/browser execution slice, PostgreSQL persistence with row-level security, optional Temporal orchestration, artifact handling, GitHub status reporting, and a working operator console. The model gateway, environment factory, and repair plane are designed but not built.

The commercial wedge is narrow and sharp: **a GitHub pull-request check that runs the tests you already have, tells you exactly why a failure happened, and fixes the test when the application legitimately changed — under your keys and inside your network.**

We believe this can become the default verification layer for AI-accelerated software development. The rest of this document explains why, what exists, what it costs, who buys it, and what could kill it.

---

## 2. The problem

### 2.1 Code volume outran verification capacity

AI coding assistants, agents, and code review tools have compressed the cost of producing a change. They have not compressed the cost of verifying one. A team that previously merged twenty pull requests a week now merges sixty, but its Playwright suite still takes eighteen minutes to run, still fails for reasons unrelated to the change, and still requires a person to decide whether a red check means "bug" or "flaky test."

The bottleneck has moved from writing code to trusting code. That is a QA problem, and the QA toolchain was not built for it.

### 2.2 The maintenance tax of end-to-end tests

E2E tests are the only tests that prove a user can complete a real journey, and they are the most expensive tests to own. Locators break when markup changes. Test data drifts. Environments differ between local, CI, and staging. A mature suite of 500 E2E tests commonly requires a dedicated engineer or a managed service simply to keep it green. That engineer spends most of their time on selector repair, wait tuning, test data setup, and triage — not on finding product defects.

The result is a well-known equilibrium: teams write a thin E2E suite, lean on unit tests and manual QA, and accept that some user-facing regressions escape to production.

### 2.3 AI-generated tests made the problem worse before making it better

The first generation of AI test tools generated more tests. More tests means more maintenance, more flakiness, and more noise unless the tool also owns execution, environment setup, and triage. Generation without ownership is a demo, not a product.

### 2.4 Cloud QA vendors force an uncomfortable trade

Managed QA services and cloud test platforms require customers to upload application access, test credentials, screenshots, traces, and sometimes production-like data. For healthcare, financial services, defense, and any organization with a serious security review process, that is a non-starter or a twelve-month procurement fight. The same organizations are precisely the ones with the largest QA budgets and the most painful regression risk.

### 2.5 Model access is becoming a governance problem

Companies increasingly standardize on approved model providers, regional endpoints, and per-team token budgets. A QA vendor that hides model choice, marks up tokens, or requires a vendor-owned API key creates a new shadow AI surface. Security teams are starting to ask three questions no incumbent answers well: Which model saw our test data? Where did the request go? Can we revoke access per tenant, per key, per run?

### 2.6 The buyer's real job to be done

> "Make sure the change I am about to merge does not break a user journey — and when it does, tell me whether the product or the test is wrong, with evidence I can act on, without sending my code or credentials to another company's cloud."

That sentence is the product requirement.

---

## 3. Why now

1. **AI code generation is mainstream.** The volume and speed of changes have increased, which increases regression risk and the value of automated verification.
2. **Playwright has become the default browser automation layer.** A large and growing share of web teams now have Playwright tests or are migrating to it. An autonomous layer that executes and repairs Playwright tests meets teams where they already are, instead of demanding a proprietary test format.
3. **Browser automation is cheap; model reasoning is the variable cost.** Deterministic replay can run thousands of steps for pennies. Selective model invocation — only on ambiguity, failure classification, or repair — makes unit economics viable at low price points.
4. **Security and data sovereignty are buying criteria.** "Self-hosted" and "BYOK" have moved from enterprise checkbox to procurement gate, especially in the mid-market.
5. **Quality tooling is consolidating.** Point tools for visual testing, test management, device clouds, and record-and-replay are being bundled. There is room for a system of record that owns the verification loop rather than one more point tool.
6. **The model layer is commoditizing.** No durable moat exists in calling a frontier model. The moat is the evidence graph, the outcome-labeled repair dataset, the execution fleet, and the trust boundary — assets that compound with usage.

---

## 4. The insight

Most AI QA products treat a failed test as a prompt. They send the DOM, the error, and the step to a model and ask, "What locator should we use?" This approach has three problems: it is slow, it is expensive, and it produces confident but unverifiable guesses.

Agnos treats a failed test as an **evidence problem**. The system captures the page state, the intended action, the DOM and accessibility tree, the network activity, and the prior successful fingerprint for that step. Then it routes the decision through the cheapest tier that can resolve it:

- **Tier 0 — deterministic replay.** A cached locator or recorded action resolves the step. Cost near zero, latency under a second. This should cover the vast majority of steps in a healthy suite.
- **Tier 1 — heuristic repair.** Structural matching, role and label similarity, and fingerprint confidence resolve the step without a model.
- **Tier 2 — pruned text reasoning.** A compressed DOM and accessibility snapshot go to a small model with a strict schema and a token budget.
- **Tier 3 — visual grounding.** A screenshot and semantic layout context go to a multimodal model only when text is insufficient.

The same routing discipline applies to failure classification: product defect, test drift, environment failure, flaky timing, data problem, or infrastructure error. Classification determines whether Agnos opens a bug, proposes a test fix, retries, or escalates. **An AI QA system that cannot distinguish a product bug from a broken test is not a QA system; it is a noise generator.**

---

## 5. The product

Agnos is organized as five planes. The planes exist because the verification loop crosses five trust boundaries: code ingestion, environment provisioning, browser execution, model access, and repair.

### 5.1 Plane 1 — Durable control plane and impact gate

- Receives GitHub pull-request webhooks (signed, deduplicated by delivery ID) or API requests.
- Creates a run record with a stable identity, tenant, repository, commit SHA, and idempotency key.
- Runs each verification as a durable workflow (Temporal optional today; PostgreSQL-backed leases as the default) so a crashed worker does not lose the run.
- Builds a static impact graph from the diff: which routes, components, and test specs are likely affected. Only affected tests run on the pull request; the full suite runs nightly or pre-merge.
- Publishes commit statuses back to GitHub, with bounded retries and a dead-letter queue for failed deliveries.
- Maintains the audit ledger: who triggered what, which artifacts were accessed, which keys were used.

**Why it matters:** impact-based selection is the difference between an eighteen-minute PR check and a three-minute one. Speed determines whether developers keep the check enabled.

### 5.2 Plane 2 — Ephemeral environments and copy-on-write data

- Provisions a preview environment per pull request or reuses an operator-provided preview URL.
- Leases the environment with a TTL, reconciles orphans, and cleans up on failure.
- For database-backed applications, branches a copy-on-write database snapshot so tests run against realistic data without touching production.
- Scrubs PII and PHI during the replication stream, before any test or model sees the data.
- Exposes a small environment adapter interface so teams can plug in Kubernetes, Docker Compose, Vercel previews, or a custom provisioner.

**Why it matters:** most E2E flakiness is environmental. A test that passes locally and fails in CI is usually a data, seed, or configuration difference. Owning the environment removes an entire class of false failures — and it is the only way to safely test destructive flows like signup, billing, and deletion.

### 5.3 Plane 3 — Pre-warmed browser fleet and perception engine

- Runs Playwright in a separate execution service with one isolated browser context per test.
- Pre-warms browser instances so a run starts in seconds, not tens of seconds.
- Blocks cross-origin requests, service workers, and WebSocket routes at the browser level; enforces an allowlisted system-under-test origin; rejects redirected top-level navigation.
- Captures structured evidence: final URL, HTTP status, ready state, console errors, page errors, failed same-origin requests, trace, screenshot, and step timings.
- Keeps browser runners stateless with respect to credentials: runners receive a scoped execution token, never a model provider key.
- Supports a fleet: multiple workers behind health probes and least-loaded routing, with admission control and bounded queues.

**Why it matters:** execution isolation is the security perimeter. If an autonomous test runner can reach arbitrary hosts or read raw keys, the product is an exfiltration vector.

### 5.4 Plane 4 — Zero-trust BYOK model gateway

This is the plane that makes Agnos defensible in security-reviewed organizations.

- **Virtual keys.** A tenant uploads a provider key once. Agnos encrypts it with an envelope key from a KMS or local keyring, stores only ciphertext plus metadata, and issues internal virtual keys scoped to user, team, provider, model, and budget.
- **Envelope encryption and rotation.** Data keys are per-tenant and rotatable. Decryption happens in the gateway process only; browser runners never see plaintext credentials.
- **Provider allowlist and regional routing.** Tenants declare which providers and regions are permitted. Requests outside policy are rejected before they leave the gateway.
- **Four-tier cognitive router.** Deterministic and heuristic tiers first; small text models second; multimodal models last. Each tier has a token and latency budget.
- **Rate limiting and failover.** Sliding-window token buckets per virtual key prevent fifty parallel runners from triggering provider 429s. Transient provider errors fail over within the allowlist.
- **Cost attribution and budgets.** Every call is attributed to a tenant, run, and step. Hard budgets stop runaway spend; soft budgets warn.
- **Audit and redaction.** Prompts and responses are logged with redaction, retention policy, and per-tenant access control. Secrets never enter logs.

**Why it matters:** the gateway converts "we use AI" into "we can prove which model saw what, under whose key, at what cost, and we can revoke it." That is what a CISO signs.

### 5.5 Plane 5 — Triage, self-healing, and repair proposals

- **Declarative tests.** Tests can be authored as YAML with intent-level statements ("click the login button") and compiled to Playwright. The first run enriches intent into a deterministic action with a cached locator; subsequent runs replay fast.
- **Two-stage healing.** Stage one is local structural matching with a confidence score. Stage two invokes the BYOK gateway only when confidence is below threshold. Healed locators are proposed, not silently applied.
- **Clean-room reproduction.** A suspected defect is reproduced in an isolated environment against a clean dataset to separate product failure from test or environment failure.
- **Failure classification and quarantine.** Flaky tests are quarantined with an expiry and a review queue; defects are filed with evidence; environment failures retry with backoff.
- **Repair proposals.** When the application legitimately changed, Agnos produces a minimal diff to the test and opens a draft pull request. A human reviews and merges. The system never merges its own repair.
- **Evaluation.** Repairs are scored against re-runs and mutation-based checks, so the system's confidence estimates are calibrated rather than asserted.

**Why it matters:** test maintenance is the recurring cost that kills QA suites. Owning repair is the retention mechanism.

---

## 6. What exists today

Honesty is part of the pitch. This is a prototype with a working vertical slice, not a finished product.

| Area | Status | Evidence |
|---|---|---|
| Control plane | Working | Loopback API with bearer auth, run lifecycle, cancellation, GitHub webhook ingress, commit status reporting |
| Durable orchestration | Working (two modes) | PostgreSQL leased claims with heartbeats, retries, fencing, recovery; optional Temporal workflow per run |
| Persistence | Working | PostgreSQL with forced RLS on a non-owner app role; append-only audit events; JSONL fallback for local dev |
| Browser execution | Working | Separate Playwright worker, isolated context per run, origin and service-worker blocking, evidence capture, admission control |
| Artifacts | Working | Trace, screenshot, result JSON; authenticated download; retention by count, age, and disk budget |
| Observability | Partial | Structured JSON logs with secret redaction; authenticated metrics; health checks; no traces, dashboards, or alerts |
| Frontend | Working | Static landing, token login, operator console with run launch, polling, cancellation, history, audit, dead-letter retry |
| Test suite | Working | 137 tests across unit, PostgreSQL integration, browser, Temporal, and end-to-end paths; CI runs seven jobs |
| Environment factory | Not built | Design only |
| BYOK gateway | Not built | Design only |
| Impact planning | Not built | Design only |
| Self-healing and repair PRs | Not built | Design only |

The prototype proves the hardest engineering claims: durable run ownership across process failures, tenant isolation at the database layer, bounded browser execution, evidence capture, and a working GitHub integration. It does not yet prove the business claims, which require design partners and production usage.

---

## 7. Customers and jobs to be done

### 7.1 Primary customer: the platform or QA lead at a 50–500 engineer company

They own a Playwright or Cypress suite, a CI pipeline, and a mandate to reduce escaped defects without adding headcount. They are measured on release confidence and CI duration. Their pain is triage and maintenance, not test authoring. They can adopt a GitHub check in a week if it is safe.

**Trigger events:** a costly production regression, a flaky-suite revolt, an AI coding rollout that increased change volume, a mandate to cut managed QA spend.

### 7.2 Secondary customer: the CTO or head of engineering at a 10–50 engineer startup

They have no dedicated QA. They merge fast, test shallowly, and feel the risk. They want an opinionated check that runs the critical journeys and tells them when something breaks. Price sensitivity is high; self-serve is essential.

### 7.3 Tertiary customer: regulated enterprise

Financial services, healthcare, insurance, and defense contractors with security review gates. They have large QA budgets, existing automation, and the hardest constraints: no vendor-held keys, no production data egress, regional model routing, audit export. They buy the self-hosted or private-cloud deployment. Sales cycles are long, but contract values and retention are high.

### 7.4 Anti-customer (for focus)

- Teams with no browser tests and no intention of writing any. Agnos is not a manual testing replacement on day one.
- Mobile-native-only teams. Web first.
- Companies that demand a fully managed, zero-setup SaaS with vendor-hosted models. They are better served by incumbents until the cloud offering matures.

### 7.5 Jobs to be done

1. When I open a pull request, tell me in minutes whether a critical user journey broke.
2. When a test fails, tell me whether the product or the test is wrong, with evidence.
3. When the UI legitimately changed, fix the test and show me the diff.
4. When security asks, show exactly which data and keys left the boundary.
5. When my suite grows, keep the cost per verified run flat.

---

## 8. Competition and positioning

| Category | Examples | Strength | Gap Agnos exploits |
|---|---|---|---|
| Managed QA services | QA Wolf, human-assisted automation shops | High-touch, reliable test creation | Expensive retainer, service not software, limited self-service, customer data exposure |
| AI test generation | Momentic, Octomind, generative test tools | Fast authoring, modern UX | Generation increases maintenance; weak environment ownership; model choice often vendor-controlled |
| Record-and-replay and visual diff | Meticulous, Playwright trace tools, visual testing vendors | Low authoring effort, strong signal on visual change | Replay breaks on data and auth flows; no failure classification or repair |
| Cloud device and cross-browser clouds | BrowserStack, Sauce Labs, LambdaTest | Device breadth, brand trust | Not a verification brain; customer still owns test quality and triage |
| Traditional test automation platforms | mabl, Testim, Applitools, Katalon | Enterprise features, integrations | Heavy suites, slow change, AI added as a feature rather than an architecture |
| Open-source frameworks | Playwright, Cypress, Selenium | Free, ubiquitous, extensible | No autonomous operation, no repair, no BYOK governance, no evidence system of record |
| Generic coding agents | Claude Code, Cursor agents, browser agents | Powerful reasoning, flexible | Not built for repeatable verification, no QA data model, no tenant isolation or audit, expensive per step |

**Positioning statement:** Agnos is the autonomous verification layer for teams that already use Playwright — deterministic when it can be, model-assisted when it must be, and fully inside the customer's trust boundary.

We are not trying to replace Playwright. We are trying to make a Playwright suite operate itself.

---

## 9. Market

### 9.1 Sizing

Public market estimates for software testing and QA automation vary widely by definition. One commonly cited estimate (Mordor Intelligence) puts the automated testing market at roughly **$9.3B in 2025, $12.0B in 2026, and $39.4B by 2031, at a ~26.9% compound annual growth rate**. Treat these as directional, not precise.

We build a bottom-up estimate instead:

- **TAM:** global spend on software test automation, managed QA, and test infrastructure. Estimate: **$12B–$20B annually**, growing with AI-generated code volume.
- **SAM:** web product teams with a browser test suite, a CI pipeline, and a cloud or self-hosted deployment preference. Estimate: **250,000–400,000 teams worldwide**, with average addressable spend of **$8,000–$25,000 per year**. SAM: **$2B–$10B**.
- **SOM (three years):** 1,500–3,000 paying teams at a blended **$12,000 ACV** → **$18M–$36M ARR**.

### 9.2 Why the market is expanding

- More code changes → more verification events.
- More AI-generated code → more review and verification demand.
- Test suites are growing, not shrinking.
- Security review is pushing buyers toward self-hosted and BYOK options, which carry higher contract values.
- QA headcount is expensive; budget is shifting from services to software.

### 9.3 Why the market is hard

- Buyers are conservative; reliability is the product, and one false negative destroys trust.
- Incumbents bundle aggressively.
- Open-source alternatives are free and good.
- Enterprise sales require SOC 2, pen tests, and reference customers.
- The market is crowded with well-funded point solutions.

The wedge must be narrow enough to win and valuable enough to expand from.

---

## 10. Business model

### 10.1 Model

Open-core with a BYOK-first architecture:

- **Self-hosted (free or low-cost):** teams run Agnos in their own infrastructure with their own Playwright workers and their own model keys. Paid support and enterprise features (SSO, audit export, RBAC, policy packs) are licensed.
- **Cloud control plane (paid):** Agnos hosts orchestration, the evidence store, dashboards, and the BYOK gateway. Browser runners can be Agnos-hosted or customer-hosted ("hybrid runner").
- **Usage component:** verified runs and model gateway calls. Because customers bring their own model keys, Agnos does not mark up tokens; Agnos charges for orchestration, evidence retention, and execution.

### 10.2 Illustrative pricing

| Tier | Target | Price (illustrative) | Includes |
|---|---|---|---|
| Free / OSS | Individuals, early teams | $0 | 1 repository, 100 verified runs/month, 7-day evidence retention, self-hosted |
| Team | Startups, mid-market | $49 per developer/month + $0.02 per verified run after 2,000 | Unlimited repositories, impact-based PR checks, 30-day retention, BYOK gateway, 3 environments |
| Business | 100–500 engineers | $99 per developer/month + usage | SSO, RBAC, audit export, 90-day retention, 10 environments, priority support |
| Enterprise | Regulated | Custom, from $60k/year | Self-hosted control plane, KMS integration, regional model routing, SLA, pen-test support, unlimited retention options |

These numbers are hypotheses to test with design partners, not commitments. The key bet is that **BYOK removes the token markup objection and makes a per-seat + per-run model palatable.**

### 10.3 Unit economics hypothesis

- A typical pull-request verification runs 40–120 test steps across 10–30 specs.
- Deterministic replay handles most steps at near-zero marginal cost.
- Model calls are concentrated in ambiguous steps and repair, estimated at 2–8% of steps.
- Infrastructure cost per verified run target: **$0.005–$0.03**.
- Price per verified run: **$0.02–$0.10**.
- Gross margin target: **70–80%** at scale, with self-hosted enterprise higher.

The risk is that healing and repair consume far more model tokens than modeled. The four-tier router and confidence thresholds are the control mechanism; the evaluation harness exists to tune them.

### 10.4 Expansion path

Land with the PR check → expand to nightly full suite → expand to environment provisioning → expand to self-healing and repair → expand to release analytics. Each step increases switching cost and data gravity.

---

## 11. Go-to-market

### 11.1 Developer-first entry

- A free GitHub App that runs an existing Playwright suite and posts a check with an evidence link.
- An open-source adapter and YAML test format to reduce adoption friction.
- Documentation and examples for the ten most common stacks.
- No sales call required for the first thousand runs.

### 11.2 Design partners

Recruit 8–12 design partners across three segments: high-growth startups, mid-market SaaS, and one regulated enterprise. Success criteria: the check stays enabled for 30 days, the team reports at least one caught regression, and the test-maintenance hours drop measurably. Pay for the enterprise design partner; give the startups a discounted plan.

### 11.3 Channels

- GitHub Marketplace and CI ecosystem integrations.
- Content: failure-classification teardowns, flaky-test postmortems, Playwright migration guides.
- Community: Playwright, Cypress, and testing conferences; open-source contribution.
- Security-led enterprise motion: publish a threat model and a BYOK architecture note; offer self-hosted pilots.

### 11.4 Sales motion

- Self-serve up to the Team tier.
- Sales-assisted for Business and Enterprise, with a security questionnaire package, SOC 2 roadmap, and a reference architecture.
- Land-and-expand through seats and environments, not through price increases.

### 11.5 The first ten customers

Ideal early adopters share four traits: a Playwright suite of 100+ tests, at least ten engineers shipping weekly, a visible cost of flakiness, and a security posture that values self-hosting or BYOK. The first ten should come from the founder's network and testing communities, not from broad paid acquisition.

---

## 12. Moat

1. **Tenant evidence graph.** Every run adds structured evidence tied to a component, route, step, and outcome. Over time this becomes a map of how each customer's application behaves — not transferable, not scrapeable, and increasingly valuable for impact selection and repair confidence.
2. **Outcome-labeled repair dataset.** Agnos learns which repairs humans accept, which classifications were correct, and which heals regressed. This is a proprietary evaluation and routing asset. Generic coding agents do not have it.
3. **Trust boundary.** Self-hosted execution, BYOK, audit, and RLS are hard to retrofit into a cloud-only competitor. Trust compounds through security reviews and reference customers.
4. **Workflow gravity.** Once the PR check, environment lease, evidence store, and repair review queue are in place, replacing Agnos means replacing the verification workflow, not a point tool.
5. **Cost structure.** Deterministic-first execution keeps marginal cost low and allows aggressive pricing that token-per-step competitors cannot match.

What is *not* a moat: access to a frontier model, a nice dashboard, or generated tests. Those are features.

---

## 13. Risks and mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| False negatives erode trust | Very high | Conservative classification, evidence-first design, shadow mode before enforcement, calibrated confidence, human review for repairs |
| False positives create noise | High | Flake quarantine, environment ownership, retries with classification, per-test stability scores |
| Security incident in a runner | Very high | Origin allowlist, service-worker and WebSocket blocking, no provider keys in runners, per-run contexts, network egress policy, self-hosted option |
| Incumbent bundling (GitHub, BrowserStack, QA vendors) | High | Narrow wedge, BYOK differentiation, open-core adoption, speed of iteration |
| Model cost or latency worse than modeled | Medium | Four-tier routing, token budgets, deterministic cache, small models first |
| Provider policy changes or outages | Medium | Allowlist with multiple providers, failover, local model support, BYOK means customer chooses |
| Open-source clone | Medium | Execution quality, evidence graph, enterprise trust features, not test format lock-in |
| Long enterprise sales cycles | High | Self-serve wedge funds survival; design partners validate; enterprise is expansion, not the first motion |
| Reputational risk from "AI replaces QA" framing | Medium | Position as augmentation: humans review repairs, engineers own strategy |
| Regulatory or data-residency constraints | Medium | Regional deployment, data processing agreements, PII scrubbing, retention controls |
| Founder/team execution risk | High | Narrow scope, prototype proof, advisory QA leaders, hire for browser automation and security |

The single biggest risk is **reliability**. A verification system that is wrong 5% of the time is unusable, regardless of how intelligent it is. Every architectural decision should be judged against that.

---

## 14. Roadmap

### Phase 0 — Foundations (current, mostly complete)

Durable run lifecycle, PostgreSQL RLS, worker isolation, evidence capture, GitHub check, operator console, test matrix. Remaining: production orchestration default, PostgreSQL-only artifact reconciliation, live GitHub App validation.

### Phase 1 — Safe multi-tenancy and BYOK gateway (next 6 months)

Tenant-bound API authentication, RBAC, tenant-scoped keys, KMS envelope encryption, virtual keys, provider allowlist, token budgets, gateway audit, rate limiting. This is the trust foundation; it must precede any customer data.

### Phase 2 — Environment factory (months 6–12)

Environment adapter interface, preview topology, copy-on-write database branching, PII scrubbing, leases and reconciliation, failure tests.

### Phase 3 — Impact planning and triage (months 9–15)

AST and diff impact graph, test selection, clean-room reproduction, structured failure classification, quarantine with expiry, cost and reliability dashboards.

### Phase 4 — Bounded self-healing (months 12–18)

Confidence-scored locator healing, budgeted model fallback, provenance and confidence thresholds, mutation-based evaluation, reviewed spec write-back.

### Phase 5 — Repair proposals (months 15–24)

Isolated coding-agent workspace, minimized evidence, fresh-environment validation, draft PR proposals, mandatory human review.

Sequencing rationale: trust and isolation first, then environments (the largest source of false failures), then intelligence. Selling intelligence before reliability is how QA startups die.

---

## 15. Metrics that matter

**North star:** verified runs per week that a customer keeps enabled.

Supporting metrics:

- PR check adoption: percentage of pull requests with an Agnos check.
- Time to signal: median seconds from webhook to posted status.
- Catch rate: defects found before merge, measured against escaped defects.
- False-failure rate: failures classified as test/environment issues versus product issues, validated by human review.
- Flake rate: tests that change outcome without a code change.
- Repair acceptance rate: proposed test fixes merged versus rejected.
- Model cost per verified run and per repaired test.
- Key adoption: percentage of tenants using BYOK versus Agnos-hosted models.
- Retention: 30/90-day check-enabled retention; net revenue retention.
- Security: time to complete a customer security review; zero key exposure incidents.

Targets for the first year of paid usage: false-failure rate under 2%, p95 time to signal under 5 minutes, repair acceptance above 70%, gross margin above 65%.

---

## 16. The ask

**Raising an illustrative $4M seed round for 18 months of runway.**

Use of funds:

- 50% engineering: BYOK gateway, environment factory, impact planner, repair pipeline.
- 20% security and compliance: threat model, pen test, SOC 2 readiness, KMS integrations.
- 15% go-to-market: design partners, developer content, GitHub Marketplace presence.
- 10% infrastructure: browser fleet, evidence storage, CI.
- 5% legal and operations.

Milestones for the round:

1. BYOK gateway in production with three design partners.
2. Ten teams running the PR check weekly.
3. Proof of at least 20 caught regressions and a measured reduction in test-maintenance hours.
4. Environment factory supporting one real preview topology end to end.
5. A published security architecture and completed external pen test.

If the reader is evaluating this idea rather than the round: the most useful feedback is not "is AI QA a market" (it is) but **which buyer feels this pain acutely enough to switch, and what evidence would make them trust an autonomous system with their release gate.**

---

## 17. Appendix A — Glossary

- **BYOK:** bring your own key. The customer supplies model provider credentials; the platform never holds them in plaintext or passes them to execution workers.
- **Virtual key:** an internal, scoped credential issued by the gateway that maps to an encrypted provider key and a policy.
- **Envelope encryption:** encrypting data keys with a master key held in a KMS or keyring, so keys can be rotated and revoked per tenant.
- **CoW:** copy-on-write database branching. A child database shares storage with a parent until a page changes.
- **RLS:** row-level security. Database-enforced tenant isolation.
- **Impact graph:** a mapping from changed code to affected routes, components, and tests.
- **Evidence bundle:** trace, screenshot, structured page facts, console and network errors, step log, and environment metadata for one run.
- **Quarantine:** removing a flaky test from the blocking gate while keeping it scheduled and tracked.
- **Clean-room reproduction:** re-running a suspected defect in an isolated environment with clean data to separate product failure from test failure.

## 18. Appendix B — Claims we want tested

This brief is seed material for a market simulation. The following claims are deliberately strong. A useful simulation should produce supporters, skeptics, and specific objections for each.

1. Teams will trust an autonomous system to gate merges if it shows evidence and never silently changes tests.
2. BYOK and self-hosting are buying criteria, not niche preferences, for a large share of mid-market and enterprise QA budgets.
3. The maintenance tax — not test authoring — is the dominant economic pain in E2E testing.
4. Deterministic-first execution gives a durable cost advantage over token-per-step AI testing.
5. A narrow PR check can expand into environment provisioning, triage, and repair without losing focus.
6. AI-generated code increases verification demand faster than it increases test automation supply.
7. Managed QA services are vulnerable to a software product that owns execution and repair.
8. Open-core adoption is compatible with enterprise security sales.
9. The evidence graph and outcome-labeled repair data are a real moat, not a data-notebook fantasy.
10. A small team can compete with incumbents by being faster, safer, and cheaper on a narrow workflow.

## 19. Appendix C — Personas for simulation

- **Priya, staff QA engineer, 300-person SaaS.** Owns 600 Playwright tests. Skeptical of AI after a failed pilot. Cares about flake rate and triage time. Would champion a tool that reduces her maintenance hours without hiding failures.
- **Marcus, CTO, 25-person startup.** No QA hire. Ships daily. Wants a check that catches broken signup and billing flows. Price-sensitive; will self-serve.
- **Dana, security architect, regulated insurer.** Blocks vendors that cannot self-host or BYOK. Cares about data residency, audit, key rotation, and incident response. Can veto any purchase.
- **Elena, VP engineering, 500-person fintech.** Measured on release velocity and escaped defects. Has budget but no patience for unreliable tooling. Needs a reference customer and a pen-test report.
- **Sam, managed-QA account executive.** Sells a retainer-based service. Will argue that autonomy cannot replace human judgment and that customers want a service, not another tool.
- **Alex, open-source Playwright maintainer.** Cares about ecosystem health, test portability, and not fragmenting the community. Will support tooling that uses standard Playwright rather than a proprietary format.
- **Ravi, platform engineer.** Will evaluate deployment complexity, Kubernetes fit, and operational burden. Hates tools that require a new agent on every node.
- **Nina, compliance lead.** Wants retention policies, data processing agreements, model provenance, and deletion guarantees. Will ask what happens to prompts and screenshots.

---

*End of brief. Version 0.1 — prepared for simulation, not for distribution as an investment offer.*
