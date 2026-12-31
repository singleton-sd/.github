#!/usr/bin/env bash
# Tests for scripts/db-migrate-guard.sh (singleton-sd/.github#28).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
G="${ROOT}/scripts/db-migrate-guard.sh"
D="sha256:$(printf 'a%.0s' $(seq 1 64))"
Z="sha256:$(printf '0%.0s' $(seq 1 64))"
fails=0

run() { env -i PATH="${PATH}" "$@" bash "${G}" 2>/dev/null; }

ok() {
  local name="$1" want="$2"; shift 2
  local out
  if ! out="$(run "$@")"; then echo "FAIL ${name}: exited non-zero"; fails=1; return; fi
  if [ "${out}" != "${want}" ]; then echo "FAIL ${name}: got '${out}'"; fails=1; return; fi
  echo "OK ${name}"
}

bad() {
  local name="$1"; shift
  if run "$@" >/dev/null; then echo "FAIL ${name}: accepted"; fails=1; return; fi
  echo "OK ${name}"
}

LIVE=(GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=singleton-sd/Leasemate-DB)

ok "live push to main, app from repo" $'app=leasemate-db\ndigest='"${D}" "${LIVE[@]}" DIGEST="${D}"
ok "explicit app" $'app=tenancy-db\ndigest='"${D}" "${LIVE[@]}" APP=tenancy-db DIGEST="${D}"
ok "dry run on a branch, placeholder digest" $'app=leasemate-db\ndigest='"${Z}" GITHUB_EVENT_NAME=pull_request GITHUB_REF=refs/pull/1/merge GITHUB_REPOSITORY=singleton-sd/leasemate-db DRY_RUN=true
ok "dry run keeps a given digest" $'app=x-db\ndigest='"${D}" GITHUB_REF=refs/heads/feat APP=x-db DRY_RUN=true DIGEST="${D}"
bad "branch without dry_run" GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/feat GITHUB_REPOSITORY=singleton-sd/x-db DIGEST="${D}"
bad "workflow_dispatch on main" GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=singleton-sd/x-db DIGEST="${D}"
bad "pull_request without dry_run" GITHUB_EVENT_NAME=pull_request GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=singleton-sd/x-db DIGEST="${D}"
bad "tag ref" GITHUB_EVENT_NAME=push GITHUB_REF=refs/tags/v1 GITHUB_REPOSITORY=singleton-sd/x-db DIGEST="${D}"
bad "live without digest" "${LIVE[@]}"
bad "tag instead of digest" "${LIVE[@]}" DIGEST=latest
bad "upper-case digest" "${LIVE[@]}" DIGEST="sha256:$(printf 'A%.0s' $(seq 1 64))"
bad "digest with newline" "${LIVE[@]}" DIGEST="${D}"$'\nevil=1'
bad "bad dry_run value" "${LIVE[@]}" DIGEST="${D}" DRY_RUN=yes
bad "app with slash" "${LIVE[@]}" DIGEST="${D}" APP=../x
bad "app with newline" "${LIVE[@]}" DIGEST="${D}" APP=$'x\nevil=1'
ok "timeout 1500" $'app=x-db\ndigest='"${D}" "${LIVE[@]}" APP=x-db DIGEST="${D}" TIMEOUT_SECONDS=1500
bad "timeout over the job limit" "${LIVE[@]}" DIGEST="${D}" TIMEOUT_SECONDS=1501
bad "timeout zero" "${LIVE[@]}" DIGEST="${D}" TIMEOUT_SECONDS=0
bad "timeout not a number" "${LIVE[@]}" DIGEST="${D}" TIMEOUT_SECONDS=1e3
bad "app starting with dash" "${LIVE[@]}" DIGEST="${D}" APP=-x

# The default equals the hook's service limit (1500 s), and the job outlasts
# the longest wait by at least 4 minutes (.github#476).
if python3 -I - "${ROOT}/.github/workflows/db-migrate.yml" <<'PY'
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
default = wf[True]["workflow_call"]["inputs"]["timeout_seconds"]["default"]  # YAML 1.1 reads "on" as True
job = wf["jobs"]["migrate"]["timeout-minutes"] * 60
sys.exit(0 if default == 1500 and job >= 1500 + 240 else f"default {default} s, job limit {job} s")
PY
then echo "OK default timeout"; else echo "FAIL default timeout"; fails=1; fi

exit "${fails}"
