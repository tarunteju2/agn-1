# Operator console — UI build notes

Status: React migration implemented; browser verification is blocked by the
current sandbox's localhost-listener restriction. The previous vanilla console
behavior is recorded below as the compatibility baseline. Current console
rendering and interactions live in `frontend/console.jsx`, built into the
same-origin `public/client.js` bundle. API routes, CSS classes, and visual
direction remain the compatibility contract.

## What changed

| File | Change |
| --- | --- |
| `frontend/console.jsx` | React components render the operator console, run list/details, health/auth states, audit trail, and GitHub status retry flow. |
| `frontend/main.jsx` | Routes `/console` to React while keeping the existing landing/login compatibility behavior. |
| `public/console.html` | Minimal same-origin shell; React owns console markup after the bundle loads. |
| `scripts/build-frontend.js` | Builds the React entry point into `public/client.js`, which the server exposes from its exact static allowlist. |
| `tests/console.spec.js` | Mocked-API Playwright coverage for loading, empty, error, unauthorized, running, completed, launch, cancellation, artifact download, and status retry interactions. |
| `public/styles.css` | New design tokens (`--panel`, `--line`, signal colors, mono type role) and every component: `ops-bar`, `launch`, `phases`, `facts`, `evidence`, `artifacts`, `table`, `audit`, `dead-letter`, `banner`, `gate`, `skel`. Responsive breakpoints at 1100 / 860 / 640 / 380 px, `prefers-reduced-motion`, `forced-colors`. |
| `public/theme.css` | Reduced to the atmosphere layer (canvas light, hero stage, grain, motion) and the few token refinements the console shares. |
| `public/index.html` | Content corrections only: evidence list marked "failures only", cancellation/restart footnote, boundary item 02 rewritten as "Default in-memory orchestration". |
| `public/login.html` | Footer brand markup aligned with the landing page. Login behaviour unchanged. |

`app.js` and `session.js` were not touched.

## Behaviour

- **Health**: `GET /health` every 30 s (and on demand). 200 → Online, 503 →
  Degraded (warn banner, launch stays enabled, note "launches may fail"),
  anything else → Offline (danger banner, launch disabled, automatic retries
  at 2 s → 30 s). 401 on any call clears the tab token, shows the gate and
  the "Session rejected" banner.
- **Launch**: `POST /runs {"suite":"smoke"}` plus an optional bounded inert
  `conversationContext` string from the launch panel textarea (trimmed,
  control-char filtered, 8,000-character cap; validation errors preserve the
  draft); one button, busy state while in flight, history + audit refresh on
  202.
- **Polling**: `GET /runs/:id` every 1.2 s only while `queued`/`running` or
  `cancelRequestedAt` is set. Stops on terminal status, on `pagehide`, and
  while the tab is hidden (resumes with a full refresh on return). Repeated
  failures back off 1×, 2×, 4× … 30 s; the third consecutive failure raises
  the "Showing the last loaded data" banner. Each tick carries its own
  `AbortController` and a generation token; selecting another run aborts the
  in-flight request.
- **Cancel**: hidden for terminal runs. Queued → canceled on the next poll;
  running → `Canceling…`, disabled, until the worker stops.
- **History**: last 100 from `/runs`, rendered newest first. Click selects;
  the latest run is auto-selected after load. Selected row gets
  `data-selected` and `aria-current`.
- **Evidence**: only for runs whose `result` carries page facts
  (`finalUrl`, `httpStatus`, `readyState`, `title`). Console errors, page
  errors, and failed requests are capped at 5 each with a "+N more not
  shown" line.
- **Artifacts**: `fetch` with the bearer header → `Blob` →
  `URL.createObjectURL` → hidden `<a download>` → revoke. Size is shown only
  when `content-length` is present; the token never appears in a URL.
- **Audit**: newest first, left border tinted by outcome
  (accepted/succeeded green, failed amber, denied red). Shows operation,
  resource, request ID (truncated, full value in `title`), relative + absolute
  time, and detail key/values.
- **Dead letters**: target, attempts, dead-lettered/finished time, short SHA,
  last error. Retry is two-step (Retry → Confirm retry / Keep, Escape keeps);
  focus returns to the Retry button after each re-render. 202 → announce and
  refresh; 409/404 → inline message plus refresh.
- **States**: skeleton → content → empty → error-with-retry for every panel;
  offline, degraded, rejected-session, and stale-data banners.

## Previous vanilla implementation verification

The following browser checks were run against the vanilla console before the
React migration. They remain useful as baseline evidence for the unchanged
styles and workflows, but do not validate the current React runtime.

- Playwright (Chromium) against the live API:
  - Zero page errors or `console.error` from app code on `/`, `/login`,
    `/console` under the strict CSP. The only console entries seen were the
    browser's own "Failed to load resource" lines for intentionally injected
    409 / 503 / aborted requests.
  - No horizontal overflow (`scrollWidth - innerWidth === 0`) at 320, 360, 390,
    768, 1024, 1440, 1920 on all three pages.
  - Keyboard-only tab order: skip link → brand → Overview → Sign out → launch →
    Copy ID → artifact buttons → Refresh → each history row → audit refresh →
    dead-letter refresh. Visible 2 px focus ring.
  - No interactive target under 44 px at 390 px.
  - `prefers-reduced-motion: reduce` and `forced-colors: active` renders
    (screenshots `console-reduced.png`, `forced-colors.png`).
  - Artifact download: `result.json` saved with correct filename; URL unchanged.
  - Cancel: queued run → `canceled`; running run → `Canceling…` (disabled) →
    `passed` when the worker finished before acknowledging. A direct 409 when
    the run had already gone terminal was handled without a page error.
- The React migration adds `npm run test:console` for those interaction states.
  The current environment blocked its local test-server bind (`listen EPERM`),
  so that suite still needs to be run where localhost listeners are permitted.

Screenshots: `docs/screenshots/`.

## Motion references

The console borrows interaction patterns, not source code or demo data, from 21st.dev:

- [Interactive Logs Table](https://21st.dev/@moumensoliman/components/interactive-logs-table-shadcnui): restrained row entrance and clear selection feedback, adapted to the existing run-history table.
- [Animated Status Badge](https://21st.dev/@isaiahbjork/components/animated-status-badge): status should respond to real state changes. Adapted to the API-backed run status and lifecycle, not a timer-driven fake completion.

Implemented in `public/styles.css` with CSS transforms/opacity and the existing Agnos tokens. No new dependencies, inline styles, sample data, or API changes. Existing `prefers-reduced-motion` rules disable motion.

## API limitations the UI works around

1. **JSONL mode has no audit and no dead letters.** `GET /audit-events` and
   `GET /github/status-reports/dead-letters` return `[]`. Both panels have
   explicit empty states that say so rather than looking broken.
2. **Local fixture results carry no page facts.** A passed run's `result` is
   `{status, suite, title, durationMs, artifacts}`, so the evidence block is
   hidden and only the raw `result.json` disclosure shows. The evidence block
   appears whenever a result does include `finalUrl` / `httpStatus` /
   `readyState` / `title`.
3. **Dead-letter records expose no per-attempt history.** The list shows
   attempts count and last error only. Last-attempt time is shown only when a
   `status_report.final` failed audit event exists; otherwise a panel note
   explains the gap.
4. **Dead-letter item ID is the run ID.** The list is keyed on run ID for
   selection and retry. A dead letter must have an `id`; the field is now read
   first so items are never keyed on `undefined`.
5. **Running server had to restart.** The process on `:4000` predated the
   audit/dead-letter routes (404s). After restart both return 200. The worker
   was started with a generated `WORKER_TOKEN` supplied through the shell only
   (not written to disk); no secrets were logged.
