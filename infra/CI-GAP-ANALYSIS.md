# Phase 1E CI gap analysis and infrastructure decisions

**Status:** preparation only. No staging environment exists in this worktree. No
existing workflow or trigger was changed. The handoff reports GitHub Actions run
`46045905512` passed all eight jobs on PR #9 merge; this report does not make a
fresh GitHub API check.

## CI inventory

One active workflow, `.github/workflows/ci.yml`, defines eight jobs: `unit`,
`postgres`, `browser`, `compose-config`, `compose-runtime-smoke`, `temporal`,
`docker-build`, and `image-scan`. `.github/workflows/supply-chain.yml` also exists
as a disabled draft (`if: false`); it does not run.

Current coverage already includes an npm CycloneDX SBOM (`npm sbom
--sbom-format=cyclonedx` in `unit`), dependency audit, and advisory Trivy scans
for locally built API and worker images. These do not yet satisfy the
container-image SBOM, enforceable image-scan, immutable action/image reference,
or signed-image provenance requirements in Workstream 1D.

## Gaps and exact insertion points

| Requirement | Current state | Exact insertion point / proposed change | Gate / dependency |
|---|---|---|---|
| Pin GitHub Actions | Floating major tags: `actions/checkout@v4` in `unit`, `postgres`, `browser`, `compose-config`, `compose-runtime-smoke`, `temporal`, `docker-build`, and `image-scan`; `actions/setup-node@v4` in `unit`, `postgres`, `browser`, and `temporal`; `actions/upload-artifact@v4` in `unit`, `browser`, and `image-scan`. | In `.github/workflows/ci.yml`, replace each `uses:` tag with a reviewed full commit SHA and retain the upstream version in a trailing comment. Do this as a separate reviewed change; do not alter triggers. | Select and verify upstream commit SHAs; automate pin freshness review. |
| Pin container images | CI uses `postgres:17-alpine`, `temporalio/auto-setup:1.25.2`, and `aquasec/trivy:0.58.1`; references are tags, not digests. | In `.github/workflows/ci.yml`, pin service images at `jobs.postgres.services.postgres.image` and `jobs.temporal.services.postgres.image` / `jobs.temporal.services.temporal.image`; pin scanner image in both `jobs.image-scan.steps` commands. Also pin built base images in the Dockerfiles before staging promotion. | Resolve reviewed `@sha256:` digests; update scanner and service versions intentionally. |
| Syft CycloneDX image SBOMs | `unit` exports an npm dependency SBOM only; no SBOM covers built API/worker images. | In `.github/workflows/ci.yml`, `image-scan`: immediately after `Build worker image` (current step around line 275), generate one CycloneDX SBOM for `agnos-api:ci` and one for `agnos-worker:ci`; upload both beside scan reports after scan steps. | Pin Syft by immutable image digest or verified binary checksum; retain SBOMs as CI artifacts. |
| Grype / Trivy image scan | `image-scan` already runs Trivy 0.58.1 for HIGH/CRITICAL, but `--exit-code 0` makes scans advisory. There is no Grype scan of an SBOM. | In `.github/workflows/ci.yml`, after image SBOM generation, add Grype (or a pinned Trivy SBOM scan) per image/SBOM. Keep the existing Trivy scan only as supplementary coverage or replace it after baseline review; change to a failing policy only with an accepted exception baseline. | Pin scanner tool/image by digest; define severity, unfixed-vulnerability, and exception policy. |
| Cosign keyless signing | `docker-build` and `image-scan` build local tags only; workflow does not push immutable image digests or grant OIDC identity. No signature is produced. | In a reviewed registry-publish workflow, after pushing API/worker images and capturing registry digests, add Cosign keyless sign steps for those digests. Put verification before promotion/deployment. `.github/workflows/supply-chain.yml` is only a disabled skeleton; it intentionally has no signing action. | Choose registry and trusted OIDC identity; grant only required `id-token: write`; pin Cosign/action; define admission verification policy. |

### CI acceptance notes

- Current workflow triggers are `push` to `main` and `phase-0-baseline`, plus
  `pull_request`. Preserve them unchanged while reviewing CI hardening.
- The current Trivy scans use `--exit-code 0`; a green job is not evidence that
  image vulnerability policy is enforced.
- Cosign signing cannot be completed against current local-only Docker tags.
  Registry publication and immutable digest capture must precede signing.
- Workstream 1D also calls for pinned Playwright/base images. Existing CI builds
  `Dockerfile.api` and `Dockerfile.worker`; review their `FROM` references when
  digest pinning is implemented. The staging runner base should be
  `mcr.microsoft.com/playwright:v1.66.0-noble` pinned by digest.

## Four infrastructure decisions for leadership sign-off

The roadmap calls for locking these choices before external staging. Options
below preserve its stated trade-offs; no production choice is assumed here.

| Decision | Options and trade-offs from roadmap | Proposed sign-off question / evidence needed |
|---|---|---|
| Primary cloud and microVM-capable runner nodes | **AWS EKS:** AWS KMS, S3, ElastiCache for Valkey, RDS/Aurora PostgreSQL 18; verify KVM or nested-virtualization availability on runner nodes (roadmap examples: C8i/M8i/R8i). **GCP GKE:** Cloud KMS, GCS, Memorystore for Valkey, Cloud SQL PostgreSQL 18; verify equivalent KVM capability. Kata Containers 4.3+ or Firecracker requires hardware virtualization; do not substitute shared-kernel containers without an explicit risk decision. | Select one cloud for initial production/staging. Require a proof-of-capability test on the exact runner node pool before approving runner isolation design. Record cloud, node family, KVM result, and managed-service PG 18 / Valkey availability. |
| Temporal Cloud or self-hosted Temporal 1.33.0 | **Temporal Cloud:** removes Temporal server operations; provides Projects/RBAC, External Storage, and Namespace Payload Encryption Validation. Roadmap notes Task Queue Fairness costs **0.1 Actions per Action** on Cloud. **Self-hosted 1.33.0:** avoids that Fairness surcharge and provides full dynamic-config control, but adds Kubernetes/server operations and upgrade/backup ownership. | Choose based on projected Action volume/cost versus on-call and operational capacity. Confirm Fairness, payload-codec/encryption, and External Storage requirements in a small staging proof. |
| Phase 1 GitHub App tenancy scope | **SaaS multi-tenant GitHub App first:** one AGN-1 app, per-installation tokens cached by installation ID, narrow permissions. **BYO GitHub App / GHES:** dedicated app credentials and explicit app-specific webhook routes; expands credential, webhook, and support scope. | Lock Phase 1 GA to the SaaS app first. Stage BYO/GHES next, reusing KMS-backed `CredentialReference` and explicit per-app webhook routes. Confirm staging app permissions/events and two-org installation plan. |
| Phase 2 `DatabaseBranchAdapter` target | **Xata managed/BYOC:** vanilla Postgres plus pgstream in-flight anonymization; roadmap warns against Xata OSS for adversarial multi-tenancy because storage/security controls remain private. **Neon / Databricks Lakebase:** best fit where customers already use Neon; anonymized branches are beta and parent-reset support is limited. **DBLab Engine:** self-hosted/customer-controlled infrastructure with fail-closed YAML masking; greater operational ownership. | Keep adapter provider-agnostic; select the first target only after scrub attestation, branch/reset lifecycle, fail-closed behavior, tenancy boundary, and customer deployment constraints pass a proof. Name target and fallback before Phase 2 implementation. |

## Scope and verification boundary

This is a static review of the checked-out workflow and roadmap text, not a
staging deployment. Do not treat the proposal manifest or disabled workflow as
production-ready. Release exit-gate evidence remains blocked until an external
staging cluster and dedicated Staging GitHub App are provisioned.
