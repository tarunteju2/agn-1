# Frontend React migration worker briefs

Workers: Haiku only (`.claude/agents/builder.md`). Caveman ultra, keep technical substance. Preserve dirty files; do not overwrite unrelated user changes. Each worker must include “Done when:” check and stop if brief ambiguity.

## Worker A — build scaffold

Goal: Add React + TypeScript + Vite + Tailwind setup for a dedicated console app entrypoint, without migrating current console behavior yet. Read `package.json`, `public/console.html`, `public/styles.css`, `public/theme.css`, `.21st/design.json`, `.21st/DESIGN.md`. Add minimal Vite config and TS config; create React mount entry that imports existing CSS token files and renders a minimal console shell placeholder, using Vite static build output at `dist/console`. Add npm build/typecheck scripts and required dependencies. Do not edit server/Docker/tests. Do not install/init shadcn generator yet; prepare compatible Tailwind baseline. Done when `npm run build` and typecheck pass.

## Worker B — static delivery/security integration

Goal: integrate safe serving of new built console files into Node API and Docker image, preserving existing `/`, `/login`, legacy assets and strict CSP. Read `src/server.js` route handler, test static-serving test, Dockerfile, compose. Since Worker A creates build outputs/config independently, first inspect current files and avoid collision; coordinate interface with orchestrator via its result before editing if route/output naming unclear. Explicit allowlist only, no arbitrary path serving. Ensure MIME and cache handling suitable for hashed Vite assets; CSP remains same-origin, no unsafe-inline. Done when static route unit tests pass and Docker build includes generated console output.

## Worker C — console migration

Goal: port existing console behavior to React/TypeScript, preserving existing API endpoints, sessionStorage token semantics, accessibility, error/loading/empty states and existing visual design. Read `public/console.html`, `public/console.js`, `public/session.js`, `public/styles.css`, `public/theme.css`, tests. Implement only after scaffold contract is known. Use Framer Motion for minimal intentional transitions, honoring reduced motion. Integrate shadcn/ui primitives only if installed/configured cleanly; do not force broad redesign. Do not edit server, Docker, package manifest or existing vanilla pages; report required dependencies/config for orchestrator to merge. Done when TypeScript/build pass and core console render/auth/run actions are represented without weakening security.

## Worker D — browser tests/docs

Goal: extend focused browser coverage for migrated console (render, auth gate/session behavior, primary interactions, responsive and reduced-motion), then update docs/progress.md and docs/decisions.md only after implementation exists. Avoid editing app/server/deployment code. Done when browser checks pass against built app. If app contract is not ready, report proposed assertions instead of guessing.
