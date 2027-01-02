#!/usr/bin/env bash
# Tests for scripts/app-template-update-check.sh (.github#550).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="${ROOT}/scripts/app-template-update-check.sh"
fails=0

run() { env -i PATH="${PATH}" "$@" bash "${S}" 2>/dev/null; }

state() {
  local name="$1" want="$2" needle="$3"; shift 3
  local out
  if ! out="$(run "$@")"; then echo "FAIL ${name}: exited non-zero"; fails=1; return; fi
  if [ "$(sed -n 's/^state=//p' <<< "${out}")" != "${want}" ]; then echo "FAIL ${name}: want '${want}', got: ${out}"; fails=1; return; fi
  if [ "$(wc -l <<< "${out}")" != 2 ] || [[ "$(sed -n 's/^reason=//p' <<< "${out}")" != *"${needle}"* ]]; then
    echo "FAIL ${name}: reason lacks '${needle}': ${out}"; fails=1; return
  fi
  echo "OK ${name}"
}

bad() {
  local name="$1"; shift
  if run "$@" >/dev/null; then echo "FAIL ${name}: accepted"; fails=1; return; fi
  echo "OK ${name}"
}

BASE=(REPOSITORY=singleton-sd/backoffice-app TEMPLATE=nest-service-template)
IDS=(SOURCE_APP_ID=101 TARGET_APP_ID=202)
KEYS=(HAS_SOURCE_KEY=true HAS_TARGET_KEY=true)
FULL=("${BASE[@]}" "${IDS[@]}" "${KEYS[@]}")

state "everything set" update "nest-service-template release" "${FULL[@]}"
state "dry run" update "nest-service-template release" "${FULL[@]}" DRY_RUN=true
state "other template" update "react-app-template release" "${FULL[@]}" TEMPLATE=react-app-template
state "the template itself" skipped "template itself" "${FULL[@]}" REPOSITORY=singleton-sd/nest-service-template
state "the template itself, other case" skipped "template itself" "${FULL[@]}" REPOSITORY=Singleton-SD/React-App-Template
state "nothing set" skipped "missing: source_app_id, source_app_private_key, target_app_id, target_app_private_key)" "${BASE[@]}"
state "no keys" skipped "missing: source_app_private_key, target_app_private_key)" "${BASE[@]}" "${IDS[@]}"
state "no target key" skipped "missing: target_app_private_key)" "${BASE[@]}" "${IDS[@]}" HAS_SOURCE_KEY=true
state "no source id" skipped "missing: source_app_id)" "${BASE[@]}" TARGET_APP_ID=202 "${KEYS[@]}"
bad "no repository" TEMPLATE=nest-service-template
bad "no template" REPOSITORY=singleton-sd/backoffice-app
bad "a template not in the list" "${FULL[@]}" TEMPLATE=db-template
bad "non-numeric id" "${FULL[@]}" SOURCE_APP_ID=abc
bad "id with newline" "${FULL[@]}" TARGET_APP_ID=$'202\nstate=update'
bad "bad dry_run" "${FULL[@]}" DRY_RUN=yes

exit "${fails}"
