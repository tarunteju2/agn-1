# Agnos

**Know when a change breaks the experience.** Agnos is an early-stage, local-first foundation for autonomous software quality assurance—built to run browser checks, capture useful evidence, and make failures easier to investigate.

<p align="center">
  <img src="docs/screenshots/agnos-demo.gif" width="820" alt="Agnos interface preview cycling through the landing page and browser run console">
</p>

> [!WARNING]
> **Agnos is not production-ready.** Today’s working slice runs a fixed browser smoke check against a configured test site. AI-driven exploration, self-healing tests, and repair proposals are not implemented.

**Explore:** [What works today](#what-you-can-try-today) · [Run locally](#try-it-locally) · [Project status](#project-status)

---

## Why Agnos?

Browser tests can catch real user-facing regressions, but a failed check is only useful if a team can understand what happened. Agnos is exploring a more evidence-centered workflow: run checks in a controlled browser, preserve the outcome, and give developers a practical place to inspect it.

The long-term idea is to connect code changes to relevant browser journeys and reduce the manual work of keeping those checks trustworthy. That is the direction of the project—not a description of capabilities that already ship.

## What you can try today

- Start a deterministic smoke run locally or accept a signed GitHub pull-request webhook.
- Run the check in a separate Playwright worker against a configured target.
- Follow run status, browse history, and cancel a run from the local console.
- Inspect a structured result, browser trace, and failure screenshot.
- Use local JSONL storage, or configure PostgreSQL for durable run and audit data with tenant-scoped access controls.
- Optionally report results to GitHub and use Temporal orchestration.

**The boundary today:** this is one fixed smoke suite, not a general-purpose test runner. Agnos does not yet generate tests, autonomously explore applications, heal broken tests, or fix application code. PostgreSQL-backed tenant controls are implemented, but they do not establish production-grade multi-tenant isolation.

## How a run works

```mermaid
flowchart LR
  A[Operator or GitHub pull request] --> B[Agnos API]
  B --> C[Run record]
  B --> D[Playwright worker]
  D --> E[Configured test site]
  D --> F[Result and browser evidence]
  F --> G[Local console or optional GitHub status]
```

The API accepts and tracks a run; the worker performs the browser check and saves its evidence. PostgreSQL and Temporal are optional modes, not prerequisites for the basic local setup. The [architecture document](architecture.md) describes the broader proposed system and clearly includes work that has not been built.

## Try it locally

**You’ll need:** Node.js 22 or later and Chromium installed through Playwright. Docker is not required for native local mode.

1. Create local configuration:

   ```sh
   cp .env.example .env
   ```

2. In `.env`, set distinct, random values for `API_TOKEN` and `WORKER_TOKEN`. Keep this file local; do not commit it.

3. Install dependencies and the browser:

   ```sh
   npm ci
   npx playwright install chromium
   ```

4. In three terminals, from the repository root, start the fixture, worker, and API:

   ```sh
   npm run fixture
   npm run worker
   npm start
   ```

   The worker prompts for its token without displaying it.

5. Open <http://127.0.0.1:4000/> and use the local fixture as the smoke-test target.

For the complete environment settings, isolated worker setup, PostgreSQL, Temporal, GitHub integration, and Compose instructions, see the [current stage report](docs/current-stage.md).

## Project status

Agnos is a working foundation under active development. The Phase 1 foundation is in progress; its exit gate is still open. A live GitHub App integration and an externally deployed multi-tenant environment have not been verified. Tenant membership is not a managed identity lifecycle, Temporal mode supports one tenant per API process, and some runtime coordination remains process-local.

Use only operator-controlled test applications and synthetic data. Browser traces and screenshots can contain sensitive page content, so treat saved artifacts as sensitive. The worker has defensive controls, but this project has not been security-reviewed or load-tested for production use. **Do not expose the API or worker publicly.**

## Contributing and project docs

If you’re interested in autonomous QA, browser-test reliability, or making this foundation easier to evaluate, the most useful first step is to run the local smoke check and explore the code. Before proposing changes, check the current limitations and stage evidence:

- [Current stage and validation evidence](docs/current-stage.md)
- [Known issues](docs/known-issues.md)
- [Architecture and proposed direction](architecture.md)
- [Product idea brief](docs/mirofish/startup-idea.md)
- [Local environment variables](.env.example)

There is no checked-in `CONTRIBUTING.md` or license file, so this README does not claim a formal contribution policy or license. Please open an issue to discuss a substantial change before investing in a large implementation.

## Development checks

```sh
npm test
npm run typecheck
npm run ci:local
```

Some integration checks need optional services or environment variables. A configured check is not proof that every optional integration has run; see the dated results and limitations in the [current stage report](docs/current-stage.md).

---

### Reference: screenshots shown in the preview

- [Landing page](docs/screenshots/hero-1440.png)
- [Running browser check](docs/screenshots/console-running.png)
- [Run console](docs/screenshots/console-1920.png)

The GIF is assembled from these checked-in screenshots; it is a visual preview, not a recording of a live run.