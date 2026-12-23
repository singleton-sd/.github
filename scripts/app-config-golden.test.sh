#!/usr/bin/env bash
# .github#82: with no app_prefix and no snapshot, the label read must stay
# byte-identical. Runs app-config-list.sh | app-config-apply.mjs on each
# label-layout fixture (az stub) and compares stdout, stderr, the exit code,
# the az calls, GITHUB_ENV, GITHUB_OUTPUT and the job summary with
# tests/fixtures/app-config/golden/<fixture>.txt. The golden files were
# written by the code before #82. Random heredoc delimiters are masked.
# --write rewrites the golden files (only when the label output is meant
# to change).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIX="$ROOT/tests/fixtures/app-config"
GOLDEN="$FIX/golden"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cp "$FIX/az-stub.sh" "$T/bin/az"
chmod +x "$T/bin/az"
write=0
[ "${1:-}" = "--write" ] && write=1

fixtures=(happy-path unlabeled unlabeled-and-override pipeline-and-gha next-public multiline keyvault-ref bad-key wrong-prefix)
for name in "${fixtures[@]}"; do
  d="$T/$name"
  mkdir -p "$d/tmp"
  : >"$d/env"; : >"$d/output"; : >"$d/summary"; : >"$d/az.log"
  set +e
  # The same environment the composite gives the pipeline in label mode.
  # shellcheck disable=SC2016 # $1 expands in the inner bash
  env -u APP_CONFIG_APP_PREFIX -u APP_CONFIG_SNAPSHOT \
    PATH="$T/bin:$PATH" RUNNER_TEMP="$d/tmp" \
    APP_CONFIG_ENDPOINT="https://ssd-global-appcs-build-prod-ae.azconfig.io" \
    APP_CONFIG_LABEL="leasemate-marketing" \
    APP_CONFIG_STORE="ssd-global-appcs-build-prod-ae" \
    APP_CONFIG_KEY_PREFIXES="PUBLIC_,NEXT_PUBLIC_,GHA_" \
    APP_CONFIG_FIXTURE="$FIX/$name.json" APP_CONFIG_AZ_LOG="$d/az.log" \
    GITHUB_ENV="$d/env" GITHUB_OUTPUT="$d/output" GITHUB_STEP_SUMMARY="$d/summary" \
    bash -c 'set -o pipefail; bash "$1/scripts/app-config-list.sh" | node "$1/scripts/app-config-apply.mjs"' _ "$ROOT" \
    >"$d/stdout" 2>"$d/stderr"
  code=$?
  set -e
  {
    echo "exit=$code"
    for part in az.log stdout env output summary; do
      echo "--- $part"
      cat "$d/$part"
    done
    # Node's stack trace names file paths and lines: keep only the error line.
    echo "--- stderr (Error lines)"
    grep -E '^(Error|::error::)' "$d/stderr" || true
  } | sed -E 's/APPCONFIG_[0-9a-f]{32}/APPCONFIG_X/g' >"$d/actual"
  if [ "$write" = 1 ]; then
    cp "$d/actual" "$GOLDEN/$name.txt"
  elif ! diff -u "$GOLDEN/$name.txt" "$d/actual"; then
    echo "FAIL: label read output changed for fixture $name" >&2
    exit 1
  fi
done
echo "OK app-config label read is byte-identical for ${#fixtures[@]} fixtures"
