# Playwright runner hardening plan

Status: phase 1D design handoff with Compose attachment; a smoke run under the profile passed locally and in CI `compose-runtime-smoke` on 2026-12-25, but full runtime validation is pending. Do not treat this document as deployed isolation. The `worker` service in `docker-compose.yml` now sets `user: pwuser`, `AGN_CHROMIUM_SANDBOX: "true"`, `shm_size: 2gb`, `cap_add: [SYS_CHROOT]`, and `seccomp=./infra/security/playwright-seccomp.json`; egress behavior under that profile is not verified, and no second runner definition should be added.

## Audit snapshot

- `Dockerfile.worker` uses `mcr.microsoft.com/playwright:v1.56.1-noble`; `package.json` pins `@playwright/test` to 1.56.1. Image tag is not digest-pinned and both are below roadmap target v1.66.0 / >=1.65.0.
- Image already runs as `pwuser`; npm install completes before `/app` ownership changes. Keep both properties.
- `src/worker.js` launches Chromium through `launchWithSafeEnvironment`. That helper now forces `chromiumSandbox: true`; if `AGN_CHROMIUM_SANDBOX` is present, it must equal `true` or launch fails closed.
- `src/browser-environment.js` passes Chromium an explicit allowlist, not the worker's full environment. Current Compose worker gets `WORKER_TOKEN`, SUT URL, and run settings, but no PostgreSQL, Valkey, GitHub, or KMS credentials.
- Worker traces are secret-equivalent. Current worker writes `trace.zip` locally and excludes it from its response artifact list. Keep traces out of public downloads, reports, and uploads; no generic scrubber is assumed safe.
- Current worker is direct Playwright smoke execution, not MCP/agent browsing. Add `--no-webmcp` when such a path is introduced; do not claim current worker consumes this flag.

## Existing Compose boundary and migration conflict

`docker-compose.yml` already defines `worker`; do not add another service there. Existing worker has `init: true`, `cap_drop: [ALL]`, `cap_add: [SYS_CHROOT]`, `no-new-privileges:true`, read-only root, and attaches to `fleet` plus `sut`, not the `control` network used by Postgres. It now sets `shm_size: 2gb` and attaches `seccomp=./infra/security/playwright-seccomp.json`; it has no `/mnt/ramdisk`. Compose defines no Valkey service (`VALKEY_URL` is an opt-in external URL), Postgres and any operator-provisioned Valkey must stay off runner networks, and API and Temporal UI published ports bind to `127.0.0.1`. These are existing/local properties, not proof of Phase 1D completion or runtime verification.

When adopting roadmap `compose.yaml` v2, migrate the existing worker rather than duplicating it. Validate the complete stack and connectivity before switching files: current network names/layout (`control`, `fleet`, `sut`, `edge`) differ from target `control_net` / `runner_net`, and runner needs narrowly scoped access to dispatch, SUT, and artifact endpoints without reaching Postgres or Valkey.

A proposal skeleton now exists at `infra/staging/COMPOSE-MANIFEST-SKELETON.yaml`; it is not runnable or deployment-ready. It already lists `init`, non-root `pwuser`, 2 GiB shm, cap drop, no-new-privileges, RAM-disk tmpfs, and isolated `runner_net`; its seccomp attachment remains TODO. It sets `AGN_DISABLE_WEBMCP`, but no current launch code consumes that variable; wire `--no-webmcp` only when an MCP/agent path exists. Reconcile this skeleton with the exact seccomp path and secret-equivalent artifact-upload design before promotion.

## Mechanical v2 changes

1. Bind every published development port explicitly to `127.0.0.1`; leave stateful services unpublished unless local operator access requires a loopback-only port.
2. Define `control_net` with `internal: true`. Put Postgres and Valkey there; keep runner off that network. Define isolated `runner_net` for runner plus only required dispatch/SUT/artifact endpoints. Never attach runner to a DB/Valkey network and never set `ipc: host`.
3. Runner runtime: `user: pwuser`, `init: true`, dedicated `shm_size: "2gb"`, `cap_drop: [ALL]`, `cap_add: [SYS_CHROOT]` for the pinned seccomp profile's `chroot` rule, `security_opt: [no-new-privileges:true, seccomp=./infra/security/playwright-seccomp.json]`, and read-only root filesystem where compatible.
4. Keep Chromium sandbox enabled. Wire `AGN_CHROMIUM_SANDBOX: "true"`; launch helper enforces the literal option and fails if this variable is set to another value.
5. Add `tmpfs: [/mnt/ramdisk:rw,noexec,nosuid,size=1g]` for transient browser/agent artifacts. Do not place secret-equivalent traces in a public volume.
6. On any MCP/agent browsing path, pass `--no-webmcp` and verify resulting browser launch arguments. Current smoke runner does not expose an MCP browsing path.
7. Runner env must contain no PostgreSQL, Valkey, GitHub, or KMS secret. For failure-artifact uploads, broker a short-lived, write-only presigned URL scoped to one tenant prefix and run; upload from runner directly. This is design only, not implemented here. Enforce tenant-scoped authorized downloads and a bucket lifecycle TTL (roadmap default 7–14 days).
8. Pin Playwright image by reviewed `@sha256` digest and upgrade `@playwright/test` / browser image as a matched pair. Build, launch, and run the browser suite under the custom seccomp profile before enabling it in shared environments.

## Seccomp provenance

`infra/security/playwright-seccomp.json` is the upstream Playwright Docker profile from v1.66.0, pinned to commit `3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4`. Source: <https://raw.githubusercontent.com/microsoft/playwright/3c14ce782706e0a5c474a7034e5eafbd4fe0b7a4/utils/docker/seccomp_profile.json>. Upstream profile SHA-256: `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`. Local file includes a JSON `$comment` provenance field; retain strict JSON syntax.

## Supply-chain gaps to close

- Runner base is a mutable version tag, not an immutable digest; Playwright image and npm package are currently 1.56.1, below roadmap target.
- `.github/workflows/ci.yml` pins GitHub Actions by major tags (for example `actions/checkout@v5`), not full commit SHAs.
- CI builds runner image and runs Trivy 0.58.1, but scan is advisory (`--exit-code 0`) and ignores unfixed findings. No blocking severity baseline is enforced.
- CI emits an npm CycloneDX SBOM; no runner-container SBOM generation/attestation is present in the workflow.
- A disabled draft supply-chain workflow exists, but no Cosign signing, build provenance attestation, or image-admission signature verification is executable/enforced.
- No container push/promotion path is defined in CI; image build/scan are local CI tags. Add digest promotion only after scan gates, SBOM/provenance publication, and signature verification are wired.
- Seccomp is sourced and pinned, and Compose attaches it to the worker. The pinned profile allows `chroot` only with `CAP_SYS_CHROOT`, so Compose grants `cap_add: [SYS_CHROOT]`; a smoke run under `pwuser`, `chromiumSandbox: true`, `shm_size: 2gb`, and the attached profile passed locally and in the CI `compose-runtime-smoke` job on 2026-12-25. Egress-denial probes and load testing remain pending.

## Verification gate for v2

- `docker compose -f compose.yaml config --quiet` (plus every profile).
- Inspect rendered runner service: non-root, init, 2 GiB `/dev/shm`, custom seccomp, no host IPC, dropped capabilities, no-new-privileges, RAM-disk tmpfs, isolated networks, and no DB/GitHub/KMS env.
- Run browser integration tests inside the target image; assert Chromium sandbox is enabled and MCP/agent launches include `--no-webmcp`.
- Probe from runner that Postgres, Valkey, and metadata endpoints are unreachable; verify failure uploads can write only to one tenant/run prefix and artifact downloads stay tenant-authorized.
