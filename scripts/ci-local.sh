#!/usr/bin/env bash
# Local approximation of .github/workflows/ci.yml. No external dependencies.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

tmpdir="$(mktemp -d)"
cleanup() { rm -rf "$tmpdir"; }
trap cleanup EXIT

results=()
failures=0

section() { printf '\n=== %s ===\n' "$1"; }

record() {
  local name="$1" status="$2"
  if [ "$status" -eq 0 ]; then
    results+=("PASS  ${name}")
    printf '[PASS] %s\n' "$name"
  else
    results+=("FAIL  ${name}")
    failures=$((failures + 1))
    printf '[FAIL] %s\n' "$name"
  fi
}

skip() {
  results+=("SKIP  ${1}")
  printf '[SKIP] %s\n' "$1"
}

check_syntax() {
  local files=(
    src/server.js
    src/worker.js
    src/capacity.js
    src/github.js
    src/postgres-store.js
    src/migrations.js
    src/db-role.js
    src/rate-limiter.js
    src/valkey-rate-limiter.js
    scripts/backup-db.js
    scripts/restore-db.js
    scripts/build-frontend.js
  )
  local f rc=0
  if [ -f src/redact.js ]; then files+=(src/redact.js); fi
  for f in src/temporal/*.js; do
    if [ -e "$f" ]; then files+=("$f"); fi
  done
  for f in "${files[@]}"; do
    if node --check "$f"; then
      printf '  ok   %s\n' "$f"
    else
      printf '  ERR  %s\n' "$f"
      rc=1
    fi
  done
  return "$rc"
}

check_compose() {
  cat > "$tmpdir/ci-local.env" <<'EOF'
API_TOKEN=ci-local-api-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
WORKER_TOKEN=ci-local-worker-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
POSTGRES_PASSWORD=ci-local-postgres-password
APP_DATABASE_PASSWORD=ci-local-app-database-password-cccccccc
EOF
  local rc=0 profile
  for profile in default temporal backup; do
    if [ "$profile" = default ]; then
      if docker compose --env-file "$tmpdir/ci-local.env" config --quiet; then
        printf '  ok   default profile\n'
      else
        printf '  ERR  default profile\n'
        rc=1
      fi
    else
      if docker compose --env-file "$tmpdir/ci-local.env" --profile "$profile" config --quiet; then
        printf '  ok   %s profile\n' "$profile"
      else
        printf '  ERR  %s profile\n' "$profile"
        rc=1
      fi
    fi
  done
  return "$rc"
}

section "Frontend TypeScript and CSS build"
if npm run typecheck; then record "frontend typecheck" 0; else record "frontend typecheck" 1; fi
if npm run build:css; then record "frontend CSS build" 0; else record "frontend CSS build" 1; fi
if npm run build:frontend; then record "frontend build" 0; else record "frontend build" 1; fi
if npm run test:console; then record "console browser tests" 0; else record "console browser tests" 1; fi

section "Syntax checks (node --check)"
if check_syntax; then record "syntax checks" 0; else record "syntax checks" 1; fi

section "Dependency audit (npm audit --audit-level=high)"
if npm audit --audit-level=high; then
  record "npm audit" 0
else
  audit_json="${TMPDIR:-$HOME/.hermes/cache/scratch}/agnos-npm-audit-$$.json"
  npm audit --json >"$audit_json" || true
  if node scripts/audit-dependencies.js "$audit_json"; then
    record "npm audit (reviewed dev-only advisory exception)" 0
  else
    record "npm audit" 1
  fi
  rm -f "$audit_json"
fi

section "Unit tests (npm test)"
if env -u TEST_DATABASE_URL npm test; then record "npm test" 0; else record "npm test" 1; fi

section "Browser tests (WORKER_BROWSER_TEST=1 npm test)"
if [ "${CI_LOCAL_BROWSER:-0}" = "1" ]; then
  if WORKER_BROWSER_TEST=1 npm test; then record "browser tests" 0; else record "browser tests" 1; fi
else
  skip "browser tests (set CI_LOCAL_BROWSER=1 to enable)"
fi

section "PostgreSQL tests (TEST_DATABASE_URL)"
if [ -n "${TEST_DATABASE_URL:-}" ]; then
  if npm test; then record "postgres tests" 0; else record "postgres tests" 1; fi
else
  skip "postgres tests (set TEST_DATABASE_URL to enable)"
fi

section "Compose configuration (default, temporal, backup profiles)"
if check_compose; then record "compose config" 0; else record "compose config" 1; fi

printf '\n=== Summary ===\n'
for line in "${results[@]}"; do
  printf '%s\n' "$line"
done
if [ "$failures" -eq 0 ]; then
  printf 'RESULT: PASS\n'
  exit 0
fi
printf 'RESULT: FAIL (%d section(s))\n' "$failures"
exit 1
