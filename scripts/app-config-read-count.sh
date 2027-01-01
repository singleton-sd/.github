#!/usr/bin/env bash
# actions/app-config-read: the prod store must give at least one public
# setting (.github#186). GHA_ keys do not count.
set -euo pipefail
# BEGIN app-config-read-count
if [ "${STORE_ENDPOINT}" != "https://ssd-global-appcs-runtime-prod-ae.azconfig.io" ]; then
  echo "OK build store: no settings check"
  exit 0
fi
count="$(python3 -I -c 'import json, os; print(sum(1 for name in json.loads(os.environ.get("APPLIED") or "{}") if not name.startswith("GHA_")), end="")')"
if [[ ! "${count}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::The prod store gave no public setting: no PUBLIC_ or <NAME>_PUBLIC_ key under app_prefix. Check the keys and the snapshot (.github#186)."
  exit 1
fi
echo "OK public settings read: ${count}"
# END app-config-read-count
