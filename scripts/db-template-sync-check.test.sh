#!/usr/bin/env bash
# Tests for scripts/db-template-sync-check.sh (engineering#162).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="${ROOT}/scripts/db-template-sync-check.sh"
fails=0

run() { env -i PATH="${PATH}" "$@" bash "${S}" 2>/dev/null; }

state() {
  local name="$1" want="$2"; shift 2
  local out got
  if ! out="$(run "$@")"; then echo "FAIL ${name}: exited non-zero"; fails=1; return; fi
  got="$(sed -n 's/^state=//p' <<< "${out}")"
  if [ "${got}" != "${want}" ]; then echo "FAIL ${name}: state '${got}', want '${want}'"; fails=1; return; fi
  if [ "$(grep -c '^reason=.' <<< "${out}")" != 1 ]; then echo "FAIL ${name}: no reason"; fails=1; return; fi
  echo "OK ${name}"
}

reason_has() {
  local name="$1" needle="$2"; shift 2
  local out
  out="$(run "$@")" || { echo "FAIL ${name}: exited non-zero"; fails=1; return; }
  if ! grep -qF -- "${needle}" <<< "${out}"; then echo "FAIL ${name}: reason lacks '${needle}'"; fails=1; return; fi
  echo "OK ${name}"
}

bad() {
  local name="$1"; shift
  if run "$@" >/dev/null; then echo "FAIL ${name}: accepted"; fails=1; return; fi
  echo "OK ${name}"
}

FULL=(REPOSITORY=singleton-sd/tenancy-db SOURCE_APP_ID=101 TARGET_APP_ID=202 HAS_SOURCE_KEY=true HAS_TARGET_KEY=true)

state "copy with everything set" sync "${FULL[@]}"
state "dry run" dry_run "${FULL[@]}" DRY_RUN=true
state "explicit dry_run false" sync "${FULL[@]}" DRY_RUN=false
state "db-template itself" skipped REPOSITORY=singleton-sd/db-template SOURCE_APP_ID=101 TARGET_APP_ID=202 HAS_SOURCE_KEY=true HAS_TARGET_KEY=true
state "db-template itself, other case" skipped REPOSITORY=Singleton-SD/DB-Template SOURCE_APP_ID=101 TARGET_APP_ID=202 HAS_SOURCE_KEY=true HAS_TARGET_KEY=true
reason_has "db-template reason" "never syncs from itself" REPOSITORY=singleton-sd/db-template
state "nothing set" skipped REPOSITORY=singleton-sd/tenancy-db
state "nothing set, dry run" skipped REPOSITORY=singleton-sd/tenancy-db DRY_RUN=true
state "no source key" skipped REPOSITORY=singleton-sd/tenancy-db SOURCE_APP_ID=101 TARGET_APP_ID=202 HAS_TARGET_KEY=true
state "no target id" skipped REPOSITORY=singleton-sd/tenancy-db SOURCE_APP_ID=101 HAS_SOURCE_KEY=true HAS_TARGET_KEY=true
reason_has "names what is missing" "missing: target_app_id, target_app_private_key" REPOSITORY=singleton-sd/tenancy-db SOURCE_APP_ID=101 HAS_SOURCE_KEY=true
bad "no repository" SOURCE_APP_ID=101
bad "non-numeric source id" "${FULL[@]}" SOURCE_APP_ID=abc
bad "id with newline" "${FULL[@]}" TARGET_APP_ID=$'202\nstate=sync'
bad "zero id" "${FULL[@]}" TARGET_APP_ID=0
bad "bad dry_run" "${FULL[@]}" DRY_RUN=yes

exit "${fails}"
