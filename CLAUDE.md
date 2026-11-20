# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Agnos is a local-first, single-tenant autonomous AI QA prototype, not production-ready. Read `README.md` for operational setup and `docs/current-stage.md` for current capabilities and limits. Preserve the Phase 0 boundary: don't introduce multi-tenant identity or RBAC without explicit approval.

## Commands

Requires Node.js 22+; install dependencies with `npm ci`.

- `npm run dev` — API with Node watch mode.
- `npm start` — start API; `npm run worker` — start browser worker; `npm run fixture` — local SUT fixture.
- `npm test` — unit and integration tests (`node --test`). Run one file with `node --test test/server.test.js`; use `node --test --test-name-pattern='pattern' test/server.test.js` to filter.
- `npm run test:browser` — standalone Playwright suite; configure `SUT_BASE_URL`.
- `npm run test:console` — builds the frontend and runs the console's mocked-API Playwright interaction tests.
- `npm run build:frontend` — bundles the React frontend with esbuild into `public/client.js`.
- `npm run ci:local` — local CI checks, including syntax, audit, tests, and Compose profile validation.
- `npm run db:init`, `npm run db:role`, `npm run db:backup`, `npm run db:restore` — database operations; see README for required environment and restore confirmation.

For native end-to-end development, copy `.env.example` to `.env`, use distinct secrets, install Chromium with `npx playwright install chromium`, then run fixture, worker, and API in separate terminals with `.env` loaded. PostgreSQL, Temporal, and worker-browser tests require their corresponding services/environment variables; see README.

## Architecture

The Node ESM API (`src/server.js`) serves both the HTTP API and static frontend assets from `public/`. Run creation and lifecycle are coordinated through a dispatcher (`src/dispatcher.js`) or optional Temporal adapter (`src/temporal/`); PostgreSQL remains the durable source of truth in Temporal mode. Storage is abstracted between local JSONL and PostgreSQL (`src/postgres-store.js`, migrations in `db/migrations/`). The separate worker (`src/worker.js`) runs Playwright against the configured SUT and writes run artifacts; the API exposes authenticated artifact downloads. GitHub webhook/status integration is optional.

The Node server serves same-origin static page shells from `public/`. `frontend/main.jsx` bundles the landing/login compatibility layer and the React console via `scripts/build-frontend.js` into `public/client.js`; `frontend/console.jsx` owns console rendering, run lifecycle interactions, audit history, and GitHub status retries. `public/app.js` retains landing/login behavior, while `public/session.js` owns session-storage token and bearer-request helpers. Shared presentation and reduced-motion rules live in `public/styles.css` and `public/theme.css`. Keep the console compatible with the server's strict CSP: external scripts/styles only, with no inline scripts or styles. `npm run test:console` exercises console interaction states in Playwright; API tests are in `test/`, and the configured SUT browser suite is in `tests/smoke.spec.js`.
