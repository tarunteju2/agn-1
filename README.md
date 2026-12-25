# Agnos

**Know when a change breaks the experience.**

Agnos is a local-first foundation for browser-based software QA. It runs a fixed smoke check against a configured test site, then keeps the result and browser evidence together so failures are easier to inspect.

<p align="center">
  <img src="docs/screenshots/agnos-demo.gif" width="820" alt="Agnos landing page and browser run console preview">
</p>

> [!WARNING]
> **Early-stage prototype — not production-ready.** Agnos currently runs a fixed browser smoke suite. It does not generate tests, explore applications autonomously, heal tests, or repair application code. **Do not expose the API or worker publicly.**

**Get started:** [Run locally](#quick-start) · [What works](#what-works-today) · [Project status](#status-and-safety)

---

## At a glance

| | |
| --- | --- |
| **Runtime** | Node.js 22+, Playwright, Chromium |
| **Default storage** | Local JSONL files and local artifacts |
| **Optional integrations** | PostgreSQL, Temporal, GitHub webhooks and status reporting |
| **Current scope** | One fixed smoke suite against a configured target |

## Quick start

This native setup starts the API, browser worker, and bundled local fixture in separate terminals. Docker is not required.

### 1. Configure local secrets

```sh
cp .env.example .env
```

Edit `.env` and set distinct, random values for `API_TOKEN` and `WORKER_TOKEN`. Keep `.env` local and never commit real secrets.

### 2. Install dependencies and Chromium

```sh
npm ci
npx playwright install chromium
```

### 3. Start the app

Run each command in its own terminal from the repository root:

```sh
npm run fixture
```

```sh
npm run worker
```

```sh
npm start
```

The worker prompts for its token without displaying it. Open <http://127.0.0.1:4000/> and run the smoke check against the local fixture.

> **Need another setup?** The [current stage report](docs/current-stage.md) covers environment settings, PostgreSQL, Temporal, GitHub integration, and Docker Compose.

## What works today

- Start a deterministic smoke run from the local console or a signed GitHub pull-request webhook.
- Execute the browser check in a separate Playwright worker against a configured target.
- Follow run status, browse history, and cancel runs from the console.
- Inspect structured results, browser traces, and failure screenshots.
- Store run and audit data locally, or configure PostgreSQL for durable storage.
- Optionally orchestrate with Temporal and report results to GitHub.

**Scope matters:** these are foundations and optional modes, not a production service. Tenant-related controls do not establish production-grade multi-tenant isolation; some coordination remains process-local, and Temporal mode supports one tenant per API process.

## How it works

```mermaid
flowchart LR
  A[Operator or GitHub PR] --> B[Agnos API]
  B --> C[Run record]
  B --> D[Playwright worker]
  D --> E[Configured test site]
  D --> F[Result and browser evidence]
  F --> G[Local console or optional GitHub status]
```

The API accepts and tracks a run. A separate worker performs the browser check and saves its evidence. PostgreSQL and Temporal are optional; neither is required for the local quick start.

The [architecture document](architecture.md) describes the broader proposed system and includes capabilities that have not been built.

## Status and safety

Agnos is under active development. The Phase 1 foundation is in progress and its exit gate remains open. A live GitHub App integration and an externally deployed multi-tenant environment have not been verified. Tenant membership is not a managed identity lifecycle.

Use Agnos only with operator-controlled test applications and synthetic data. Browser traces and screenshots may contain sensitive page content; treat saved artifacts as sensitive. Defensive controls are present, but the project has not been security-reviewed or load-tested for production use.

## Development

Run the core checks from the repository root:

```sh
npm test
npm run typecheck
npm run ci:local
```

Some integration checks require optional services or environment variables. See the dated evidence and limitations in the [current stage report](docs/current-stage.md); a configured check does not mean every optional integration has run.

## Project docs

- [Current stage and validation evidence](docs/current-stage.md)
- [Known issues](docs/known-issues.md)
- [Architecture and proposed direction](architecture.md)
- [Product idea brief](docs/mirofish/startup-idea.md)
- [Environment variables](.env.example)

There is no checked-in `CONTRIBUTING.md` or license file, so this README does not claim a formal contribution policy or license. For a substantial change, open an issue to discuss the approach first.

### Preview images

- [Landing page](docs/screenshots/hero-1440.png)
- [Running browser check](docs/screenshots/console-running.png)
- [Run console](docs/screenshots/console-1920.png)

The GIF above is assembled from these screenshots. It is a visual preview, not a recording of a live run.
