# Reverse-Engineering Hardening (BLA)

Agnos serves a single browser bundle (`public/client.js`) to every console visitor. That file is
readable by anyone who opens DevTools, so it is the only shipped artifact where obfuscation buys
anything. `npm run harden:frontend` runs [BLA "Blind LLM Agents"](https://github.com/qybaihe/bla)
(`bla-agents`, pinned to `3.13.1`) over the built bundle and injects its Counter-REA shield: a
seed-derived interlock corpus, decoy call-graph pinnacles, opaque-true predicates, and decoy source
maps. The goal is cost, not secrecy — an automated reverse-engineering agent burns far more tokens
reading the bundle than it did before.

## What is hardened, and what is not

| Surface | Hardened? | Why |
| --- | --- | --- |
| `public/client.js` (served bundle) | Yes, at build time | Only artifact an outsider can read |
| `public/client.js.map` | Deleted in the image | Not served (`STATIC_FILES`), but the old image build shipped the full original source inside it |
| Server source (`src/`, `db/`, `scripts/`) | No | The repository is public; weaving server source hides nothing from someone who can read GitHub |
| `.env`, local secrets | Never | Excluded from BLA runs; `bla lint .` flags `.env` as a release-hygiene leak |

BLA's own coverage contract says the same: client-side shields do not enforce authorization.
Every API check still has to hold server-side — hiding the console bundle must never be the thing
that protects a route.

## How to run it

```bash
npm run harden:frontend       # harden the existing public/client.js in place
npm run build:release         # production CSS + bundle (no sourcemap) + hardening
```

`Dockerfile.api` does the same inside the build stage: `ENV NODE_ENV=production` (so `build:frontend`
skips the sourcemap), then `npm run harden:frontend`, then `rm -f public/client.js.map`.
`.dockerignore` mirrors `.gitignore` for local scratch (`HANDOFF-*.md`, `.gstack`, `.remember`, …)
so it never reaches the build context.

Knobs (environment variables read by [scripts/harden-frontend.js](../scripts/harden-frontend.js)):

| Variable | Default | Meaning |
| --- | --- | --- |
| `BLA_INTENSITY` | `balanced` | `stealth` \| `balanced` \| `maximum` \| `bankrupt` |
| `BLA_SEED` | `agnos-console-v1` | Seeds BLA's PRNG (see the caveat below) |
| `BLA_SKIP_FRONTEND_HARDENING` | unset | `1` skips hardening entirely |

The script writes in place, keeps a temp copy of the original, refuses a bundle that is already
hardened (BLA output is not re-hardened), and restores the original bytes if `bla verify` rejects
the result. `public/client.js` stays gitignored; nothing hardened is committed.

## Measured cost

Measured on 2026-12-25 against the bundle built at commit `7adec40` (1,286,986 bytes, 226,057 gzip):

| Intensity | Raw bytes | gzip | Growth | BLA defense score | Token amplification (estimate) |
| --- | --- | --- | --- | --- | --- |
| none | 1,286,986 | 226,057 | — | — | — |
| `stealth` | 3,870,720 | 600,790 | 3.0x | 92 | 222x |
| `balanced` (default) | 3,942,359 | 613,567 | 3.1x | 92 | 347x |
| `maximum` | 18,785,038 | 2,890,638 | 14.6x | 92 | 397x |

`balanced` is the default: roughly 3x the bytes (613 KB gzipped, still a single request) for most of
the structural friction. `maximum` multiplies the byte cost ~15x for a bundle the browser must parse
on every console load; drop to `stealth` or `balanced` if that ever shows up in load timings. BLA's
own `defend` default (`bankrupt`) was larger still and is not wired into this project.

These are **structural estimates** from `bla verify` (`tokenAmplificationFactor`,
`defenseScore`), not measured attacker results. BLA's JavaScript string encoding is reported to hold
against its sibling REA agent at raised budgets, but this repository ships no red-team measurement of
its own.

## Verification

BLA's `functionalIntegrityVerified` is always `false` — it checks structure, not behaviour. The
console bundle is verified with the browser suite instead:

```bash
npm run test:console    # 12 Playwright console tests against the served bundle
```

On 2026-12-25 the same 12 tests passed with the original bundle, the `stealth` bundle, and the
`balanced` bundle, so the shield does not change console behaviour. CI's `browser` job builds the
unhardened bundle and therefore will not catch a hardening regression — run `npm run test:console`
after `npm run harden:frontend` whenever the shield or the console changes. `test/frontend-hardening.test.js`
covers the script's guards and the image wiring under `npm test`.

The image build itself was checked with `docker build -f Dockerfile.api`: the resulting
`/app/public/client.js` carries the hardened corpus (3.7 MB) and `/app/public/client.js.map` does not
exist; `bla-agents` is absent from the runtime stage.

## Caveats

- **Seed is not secrecy.** The seed is a public default in this repository; it makes BLA's PRNG
  reproducible in principle, it does not make the shield keyed. Re-hardening with the same seed is not
  byte-stable (each run emits fresh nonces), so do not treat hardened output as build-reproducible.
- **The bundle still ships to the browser.** Everything the console needs is still readable by
  someone who runs the code; string encoding hides values from text search, not from a debugger.
  Credentials must never reach the client — that is why the console stores its API token in
  `sessionStorage` only and every request re-checks the server.
- **BLA scores are estimates.** `defenseScore` is a soft-capped structural gate score, not a
  cryptographic claim.
