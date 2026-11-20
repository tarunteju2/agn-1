# Agnos — Pitch Deck

**Seed round · Confidential · 2026**
*Autonomous QA that runs on your keys, inside your trust boundary.*

> How to read this document: each section is one slide. The headline is what appears on the slide; the bullets are the on-slide content; "Speaker notes" is what the presenter says. The deck is intentionally written to invite reaction — investors, engineers, security reviewers, and QA practitioners should each find something to challenge.

---

## Slide 1 — Title

# Agnos

### The autonomous verification layer for AI-accelerated software.

**Your keys. Your data. Your evidence.**

Seed round · 2026 · Confidential

**Speaker notes:**
Agnos is an autonomous QA platform. We run end-to-end tests on every pull request, tell you whether a failure is a product bug or a broken test, fix the test when the application legitimately changed, and do all of it without your model keys or source code leaving your control. We have a working prototype and a clear path to the first ten design partners.

**Reaction hook:** Does "autonomous QA" sound like another AI testing wrapper, or like infrastructure?

---

## Slide 2 — The problem

# Code is shipping faster than anyone can verify it.

- AI assistants and coding agents have multiplied change volume. Verification capacity has not moved.
- End-to-end suites are the only proof a user journey works — and the most expensive tests to own.
- Mature suites need a dedicated engineer just to fight locators, waits, data, and flakiness.
- When a check goes red, someone must still decide: product bug, test drift, environment issue, or flake?
- Most teams respond by testing less and hoping.

**One sentence:** The bottleneck moved from writing code to trusting code.

**Speaker notes:**
Every engineering leader we talk to has the same story. They rolled out an AI coding assistant, merge volume went up 30–60%, and their test suite did not get faster, more stable, or easier to triage. The PR check is now the slowest and least trusted part of the pipeline. Teams disable checks or override them. That is the failure mode we are attacking.

**Reaction hook:** Is the QA bottleneck real, or are teams just underinvesting in tests?

---

## Slide 3 — Why now

# Four shifts make this possible and necessary.

1. **AI code volume.** More changes mean more regression surface and more verification events per day.
2. **Playwright is the default.** Teams already have browser tests or are migrating. We meet them where they are.
3. **Deterministic replay is nearly free.** Model reasoning can be reserved for the 2–8% of steps that actually need it.
4. **Security moved into the buying criteria.** Self-hosting and BYOK are now procurement gates, not nice-to-haves.

**Speaker notes:**
The timing argument is not "models got better." It is that the economics of execution flipped. Ten years ago browser automation was expensive and models were useless. Today browser execution is cheap and model calls are the variable cost. A system that knows when *not* to call a model can undercut every token-per-step competitor. At the same time, enterprises are rejecting vendors that hold their keys.

**Reaction hook:** Is Playwright's dominance durable, or will the browser layer be commoditized by agents?

---

## Slide 4 — The insight

# AI QA is an evidence problem, not a prompt problem.

- Sending a failed step to a model produces expensive, confident guesses.
- Agnos captures the page state, the intended action, the DOM and accessibility tree, the network activity, and the last known-good fingerprint.
- Then it routes through the cheapest tier that can decide:
  - **Tier 0** — deterministic replay (sub-second, near-zero cost)
  - **Tier 1** — heuristic structural repair
  - **Tier 2** — pruned text reasoning, small model, strict schema
  - **Tier 3** — visual grounding, multimodal, last resort
- Classification determines the action: file a bug, fix the test, retry, or escalate.

**Speaker notes:**
The core architectural bet is deterministic-first. If we can replay a step, we never call a model. If structure can resolve it, we still do not call a model. Models are reserved for genuine ambiguity and for repair proposals. This is why our unit economics can work at low price points — and why our latency can be measured in seconds instead of tens of seconds.

**Reaction hook:** Can heuristics really cover most steps, or is that wishful thinking?

---

## Slide 5 — The product

# Five planes. One verification loop.

| Plane | Responsibility | Status |
|---|---|---|
| 1. Control plane | Webhooks, durable runs, impact selection, GitHub status, audit | Built |
| 2. Environment factory | Preview environments, CoW data, PII scrubbing, leases | Designed |
| 3. Browser fleet | Pre-warmed Playwright, isolated contexts, evidence capture | Built |
| 4. BYOK gateway | Virtual keys, envelope encryption, tiered router, budgets, failover | Designed |
| 5. Triage and repair | Classification, self-healing, clean-room repro, repair PRs | Designed |

**Speaker notes:**
We deliberately built the unglamorous planes first. The control plane and the browser fleet are the trust perimeter and the evidence source. The model gateway and the repair plane are where the intelligence lives, but they are worthless without reliable execution underneath. This ordering is also the roadmap: trust, then environments, then intelligence.

**Reaction hook:** Is a five-plane architecture a strength or a sign of scope creep?

---

## Slide 6 — How it works

# From pull request to verdict in minutes.

1. **Ingest** — signed GitHub webhook, deduplicated, bound to a tenant and commit.
2. **Plan** — diff parsed into an impact graph; only affected specs run on the PR.
3. **Provision** — an environment lease is created, or an operator-provided preview is reused.
4. **Execute** — Playwright runs in an isolated worker context; evidence is captured per step.
5. **Classify** — rule-based signals first, model assistance only for ambiguity.
6. **Report** — a GitHub check links to the verdict, evidence bundle, and proposed repair.
7. **Learn** — human accept/reject decisions calibrate the next run.

**Speaker notes:**
The loop is intentionally boring. Boring is good in a release gate. The interesting part is steps five and seven: classification with evidence, and a feedback loop that learns which repairs humans accept. That loop is the start of the data moat.

**Reaction hook:** What happens when the system is wrong — and how quickly can a human override it?

---

## Slide 7 — Product proof

# It already runs end to end.

- A real API, worker, and fixture complete a Playwright run and post a result.
- PostgreSQL persistence with forced row-level security on a non-owner role.
- Durable run ownership: leases, heartbeats, retries, stale-worker fencing, recovery.
- Optional Temporal workflow per run; cancellation works across processes.
- Browser isolation: origin allowlist, service-worker and WebSocket blocking, one context per run.
- Evidence: trace, screenshot, structured page facts, console and network errors.
- 137 automated tests; seven CI jobs; operator console with live run state.

**What is not built:** the environment factory, the BYOK gateway, impact planning, self-healing, and repair PRs.

**Speaker notes:**
We are not pitching a slideware architecture. The hardest reliability claims are already implemented and tested: a worker crash does not lose a run, a stale worker cannot overwrite a newer attempt, tenant isolation is enforced by the database, and a cancellation propagates across processes. What is missing is the product surface on top of that foundation.

**Reaction hook:** A prototype with no customers — how much does that de-risk the business?

---

## Slide 8 — Market

# A large market with a narrow entry point.

- Automated testing market estimates: **~$12B in 2026**, growing toward **~$39B by 2031** at roughly **27% CAGR** (Mordor Intelligence; directional).
- Bottom-up serviceable market: **250k–400k web teams** with a browser suite and CI, at **$8k–$25k** annual addressable spend → **$2B–$10B SAM**.
- Three-year obtainable target: **1,500–3,000 paying teams** at **$12k blended ACV** → **$18M–$36M ARR**.
- Entry point: one pull-request check for teams already using Playwright.

**Speaker notes:**
We use public estimates only as direction. The bottom-up number is what we underwrite: teams with browser tests, a CI pipeline, and enough release velocity to care. We do not need to win the entire testing market. We need a few thousand teams to replace a broken verification workflow with one that operates itself.

**Reaction hook:** Is $12k ACV realistic for a QA check, or does this become a $50/month developer tool?

---

## Slide 9 — Business model

# BYOK removes the token markup objection.

| Tier | Buyer | Price (illustrative) |
|---|---|---|
| Free / OSS | Individuals, early teams | $0 — 1 repo, 100 runs/month |
| Team | Startups and mid-market | $49/dev/month + usage after 2,000 runs |
| Business | 100–500 engineers | $99/dev/month + usage, SSO, audit, RBAC |
| Enterprise | Regulated | From $60k/year, self-hosted, KMS, SLA |

- Customers bring model keys; Agnos charges for orchestration, execution, and evidence.
- Target infrastructure cost: **$0.005–$0.03 per verified run**; target gross margin **70–80%**.
- Expansion: PR check → nightly suite → environments → repair → release analytics.

**Speaker notes:**
The pricing hypothesis is per-seat plus per-run. BYOK is what makes it defensible: customers do not feel marked up on tokens, and we do not carry provider cost volatility. The risk is that model usage in healing and repair is higher than modeled. The four-tier router, confidence thresholds, and token budgets are the controls; the evaluation harness tells us when they slip.

**Reaction hook:** Would a per-run price survive a customer running 50,000 tests a month?

---

## Slide 10 — Competition

# Everyone sells a piece. Nobody owns the loop.

| Category | Examples | What they miss |
|---|---|---|
| Managed QA services | QA Wolf, automation shops | Service economics, limited self-service, data exposure |
| AI test generation | Momentic, Octomind | More tests, same maintenance; weak environment ownership |
| Record/replay and visual diff | Meticulous, visual testing vendors | No classification or repair; breaks on data and auth |
| Device clouds | BrowserStack, Sauce Labs, LambdaTest | Execution only; customer still owns triage |
| Traditional platforms | mabl, Testim, Applitools | Heavy suites, AI as a feature, not architecture |
| Open-source frameworks | Playwright, Cypress | No autonomous operation, repair, or governance |
| General coding agents | Claude Code, Cursor agents | Not repeatable verification; no QA data model or audit |

**Positioning:** Agnos makes your existing Playwright suite operate itself — deterministically when possible, with models when necessary, inside your trust boundary.

**Speaker notes:**
We are not claiming competitors are bad. QA Wolf built a real business proving teams will pay for test ownership. Momentic proved AI-native authoring has demand. BrowserStack owns execution. The gap is the loop: plan, provision, execute, classify, repair, learn — with tenant isolation and BYOK governance. That is a system of record, not a point tool.

**Reaction hook:** Why won't GitHub, BrowserStack, or a coding-agent vendor simply build this?

---

## Slide 11 — Moat

# What compounds when you run the loop.

1. **Evidence graph** — every run maps application behavior to components, routes, steps, and outcomes. Tenant-specific and non-transferable.
2. **Outcome-labeled repair data** — accepted and rejected repairs calibrate classification and confidence. Generic agents do not have it.
3. **Trust boundary** — self-hosting, BYOK, audit, and RLS are hard to retrofit into cloud-only products.
4. **Workflow gravity** — the gate, environment lease, evidence store, and repair queue become the team's verification workflow.
5. **Cost structure** — deterministic-first execution supports pricing token-per-step competitors cannot match.

**Speaker notes:**
We are explicit about what is not a moat: model access, dashboards, and generated tests. Those are features. The moat is the data that accumulates from operating the loop and the trust posture that lets regulated buyers say yes. Both take time to replicate, which is exactly what we need.

**Reaction hook:** Is "data moat" credible for a company with zero customers?

---

## Slide 12 — Go-to-market

# Developer-first wedge, security-led expansion.

- **Free GitHub App** runs an existing Playwright suite and posts a check with an evidence link.
- **Design partners:** 8–12 teams across startup, mid-market, and one regulated enterprise.
- **Channels:** GitHub Marketplace, CI ecosystem, testing communities, failure-classification content.
- **Sales motion:** self-serve to Team; sales-assisted for Business and Enterprise.
- **Security-led enterprise motion:** published threat model, BYOK architecture note, self-hosted pilot, external pen test.
- **Expansion:** seats, environments, and nightly suites — not price increases.

**First-ten-customer profile:** 100+ Playwright tests, 10+ engineers shipping weekly, visible flake pain, security posture that values BYOK or self-hosting.

**Speaker notes:**
The first thousand runs should require no sales call. The first ten customers should come from the founder's network and testing communities. Enterprise is an expansion motion, not the initial motion, because the sales cycle would starve the company. We win the developer, then pass the security review.

**Reaction hook:** Can a bottom-up developer tool survive a buyer who requires SOC 2 before the first paid run?

---

## Slide 13 — Roadmap

# Trust first. Environments second. Intelligence third.

| Phase | Focus | Timeline |
|---|---|---|
| 0 | Durable execution, RLS, worker isolation, evidence, GitHub check | Now (prototype) |
| 1 | Tenant auth, RBAC, BYOK gateway, KMS, budgets, policy | 0–6 months |
| 2 | Environment factory, previews, CoW data, PII scrubbing | 6–12 months |
| 3 | Impact planning, test selection, clean-room triage, quarantine | 9–15 months |
| 4 | Confidence-scored healing, calibrated evaluation, spec write-back | 12–18 months |
| 5 | Repair PR proposals with mandatory human review | 15–24 months |

**Sequencing rationale:** Selling intelligence before reliability is how QA startups die. Environments are the largest source of false failures. Trust is the gate for every enterprise buyer.

**Speaker notes:**
The order is deliberate and slightly contrarian. Most AI QA companies start with generation and healing because it demos well. We start with the boring infrastructure because a release gate that is wrong is worse than no gate. The model gateway is next because it unlocks design partner adoption with security review.

**Reaction hook:** Is 18 months to repair proposals too slow for this market?

---

## Slide 14 — Risks

# The honest list.

- **Reliability:** one false negative can end a customer relationship. Mitigation: evidence-first, conservative classification, shadow mode.
- **Noise:** false positives destroy adoption. Mitigation: quarantine, environment ownership, stability scores.
- **Security:** browser runners are an attack surface. Mitigation: origin allowlist, no keys in runners, isolated contexts, egress policy.
- **Incumbents:** bundling from GitHub, BrowserStack, and QA vendors. Mitigation: BYOK differentiation and speed.
- **Unit economics:** healing may cost more than modeled. Mitigation: tiered routing and hard budgets.
- **Enterprise sales:** long cycles. Mitigation: self-serve wedge funds survival.
- **Market framing:** "AI replaces QA" triggers resistance. Mitigation: human review, augmentation positioning.

**Speaker notes:**
We are not going to pretend this is low risk. The single biggest risk is reliability. A verification system that is wrong five percent of the time is unusable, no matter how intelligent it looks. Every architectural choice — deterministic first, evidence bundles, human-approved repairs — is a response to that risk.

**Reaction hook:** Which of these risks would an investor consider unmitigable?

---

## Slide 15 — Team

# Small team, unusual fit.

- Founder: full-stack engineer with production browser automation, distributed systems, and security experience.
- Prototype built end to end: API, worker, PostgreSQL RLS, Temporal workflows, artifacts, console, CI.
- Advisors: QA leaders and security practitioners (to be formalized).
- Hiring plan: browser automation engineer, platform/security engineer, developer advocate.

*Placeholder: replace with verified bios before an external raise.*

**Speaker notes:**
The prototype is the team slide. One person built a working, tested vertical slice with tenant isolation and durable orchestration. That is evidence of execution speed and systems judgment. The first hires should deepen browser execution and security, not add sales headcount prematurely.

**Reaction hook:** Is a solo founder credible for infrastructure sales to enterprises?

---

## Slide 16 — The ask

# $4M seed · 18 months.

**Use of funds**

- 50% engineering: BYOK gateway, environment factory, impact planner, repair pipeline
- 20% security and compliance: threat model, pen test, SOC 2 readiness, KMS
- 15% go-to-market: design partners, developer content, marketplace
- 10% infrastructure: browser fleet, storage, CI
- 5% legal and operations

**Milestones**

1. BYOK gateway live with three design partners.
2. Ten teams running the PR check weekly.
3. Twenty caught regressions and measured maintenance-hour reduction.
4. Environment factory supporting one real preview topology.
5. Published security architecture and completed external pen test.

**Closing:** The verification layer for AI-accelerated software should be autonomous, evidence-based, and owned by the customer's trust boundary. That is Agnos.

**Speaker notes:**
If you take one thing away: we are building the verification layer for a world where code is generated faster than humans can check it. The product is not an AI test generator. It is a trustworthy, self-operating QA system that runs on the customer's keys and proves its conclusions. The round buys the trust foundation and the first ten reference customers.

**Reaction hook:** What would make this a "yes" in 18 months — and what would make it a "no"?

---

## Appendix — Objection handling

**"QA is a service business; developers won't manage tests."**
They will manage a check that is reliable and fast. The service model exists because suites are miserable to own. Remove the misery and the software can win.

**"AI will make tests unnecessary."**
AI increases change volume. Verification demand scales with change, not shrinks with generation.

**"Playwright already does this."**
Playwright executes. It does not plan, provision, classify, repair, govern keys, or prove tenant isolation.

**"Security teams will never allow autonomous browser agents."**
That is why we self-host, isolate contexts, block egress, and keep provider keys out of runners. The architecture is the sales pitch.

**"Why not just use an LLM agent to click through the app?"**
Agents are non-deterministic and expensive per step. Verification needs repeatable execution, byte-level evidence, and a cost curve that survives tens of thousands of runs.

**"What stops a competitor from copying this?"**
Time. The trust posture, evidence graph, and repair dataset compound; the control plane is real engineering, not a prompt.

---

*End of deck. Version 0.1 — prepared for market simulation, not as an offer of securities.*
