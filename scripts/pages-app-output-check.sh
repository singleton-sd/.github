#!/usr/bin/env bash
# Check a Pages build output before upload (pages-build-app.yml) or deploy
# (pages-deploy-app.yml). ADR-026 D1: static files only, with one exception
# (ADR-026 Amendment, 19 Dec 2026; rules/ci.md; #66): with FUNCTIONS=true the
# output must carry the ADR-033 /api/bff proxy as a compiled _worker.js
# directory and a _routes.json that routes only /api/bff/* to it.
#
#   SITE       build output directory (required)
#   FUNCTIONS  true|false (default false)
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

site="${SITE:-}"
functions="${FUNCTIONS:-false}"
[ -n "${site}" ] || fail "SITE is required."
case "${functions}" in
  true|false) ;;
  *) fail "functions must be true or false (got '${functions}')." ;;
esac
[ -d "${site}" ] || fail "${site} is not a directory."
[ -f "${site}/index.html" ] || fail "The build output has no index.html at its root."
# Regular files only inside the output (.github#323). upload-artifact follows
# a symlink and uploads its target, so this matters before an upload; after a
# download there are no symlinks left, and it is only a backstop. The output
# folder itself may be a symlink (-mindepth 1 under "${site}/").
link="$(find "${site}/" -mindepth 1 -type l -print -quit)"
[ -z "${link}" ] || fail "The build output contains a symlink (${link#"${site}"/}). Pages deploys regular files only."

worker="${site}/_worker.js"
routes="${site}/_routes.json"

if [ "${functions}" != "true" ]; then
  # Server code would run on Cloudflare (Pages Functions). Without the opt-in
  # an app ships static files only.
  if [ -e "${worker}" ] || [ -L "${worker}" ]; then
    fail "The build output contains _worker.js (Pages Functions), but functions is off. Static files only unless the caller opts in (ADR-033 /api/bff proxy only)."
  fi
  echo "OK static output, $(find "${site}" -type f | wc -l) files"
  exit 0
fi

if [ -L "${worker}" ] || [ ! -d "${worker}" ]; then
  fail "functions is on, but the output has no _worker.js directory (compiled by pages-build-app with functions: true)."
fi
[ -f "${worker}/index.js" ] || fail "_worker.js/index.js is missing."
if [ -L "${routes}" ] || [ ! -f "${routes}" ]; then
  fail "functions is on, but the output has no _routes.json."
fi
# Only the ADR-033 proxy may run as a Function: include must be exactly
# ["/api/bff/*"], so every other path is served as a static file.
python3 -I - "${routes}" <<'PY'
import json, sys
path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
except (OSError, ValueError) as err:
    sys.exit(f"::error::_routes.json is not valid JSON: {err}")
if not isinstance(data, dict) or data.get("version") != 1:
    sys.exit("::error::_routes.json must be an object with version 1.")
if data.get("include") != ["/api/bff/*"]:
    sys.exit(f"::error::_routes.json include must be exactly [\"/api/bff/*\"] (got {json.dumps(data.get('include'))}). Only the ADR-033 /api/bff proxy may be a Function.")
exclude = data.get("exclude", [])
if not isinstance(exclude, list) or not all(isinstance(x, str) for x in exclude):
    sys.exit("::error::_routes.json exclude must be a list of strings.")
PY
echo "OK output with the /api/bff Function, $(find "${site}" -type f | wc -l) files"
