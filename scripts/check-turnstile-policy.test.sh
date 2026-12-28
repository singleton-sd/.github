#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/check-turnstile-policy.sh"
T="$(mktemp -d)"
mkdir -p "$T/locales" "$T/ws"
trap 'rm -rf "$T"' EXIT
# pages-build-app-config.yml runs the script from its helper checkout.
ln -s "$ROOT" "$T/ws/.github-workflows-src"

# pages-build.yml keeps its own copy of the guard (.github#306), and
# pages-build-app-config.yml runs the script: run every case against both
# steps too, and require the same flag block in pages-build.yml.
python3 -I - "$ROOT" "$T" <<'PY'
import sys, yaml, re
root, out = sys.argv[1], sys.argv[2]
def block(text, where):
    m = re.search(r"^ *# BEGIN lead-intake-flag\n(.*?)^ *# END lead-intake-flag$", text, re.S | re.M)
    assert m, f"{where}: no lead-intake-flag block"
    return "\n".join(l.strip() for l in m.group(1).splitlines())
def step(wf, name):
    doc = yaml.safe_load(open(f"{root}/.github/workflows/{wf}"))
    found = [s for j in doc["jobs"].values() for s in j.get("steps", []) if s.get("name") == name]
    assert len(found) == 1, (wf, name, len(found))
    return found[0]
want = block(open(f"{root}/scripts/check-turnstile-policy.sh").read(), "check-turnstile-policy.sh")
pb = step("pages-build.yml", "Require Turnstile site key")
assert block(pb["run"], "pages-build.yml") == want, "pages-build.yml: the lead-intake-flag block differs from check-turnstile-policy.sh"
open(f"{out}/pages-build.sh", "w").write(pb["run"])
ac = step("pages-build-app-config.yml", "Require Turnstile site key from App Configuration")
assert "lead-intake-flag" not in ac["run"], "pages-build-app-config.yml runs the script, not a copy"
assert ac["env"]["TURNSTILE_KEY_WHERE"] == "PUBLIC_TURNSTILE_SITE_KEY in Azure App Configuration", ac["env"]
open(f"{out}/pages-build-app-config.sh", "w").write(ac["run"])
PY

# run <runner> [VAR=value...]: run one copy of the guard with only the given
# variables (TURNSTILE_KEY_WHERE as the app-config step sets it).
run() {
  local runner="$1" extra=()
  shift
  [ "${runner##*/}" = pages-build-app-config.sh ] && extra=(TURNSTILE_KEY_WHERE="PUBLIC_TURNSTILE_SITE_KEY in Azure App Configuration")
  : >"$T/env"
  set +e
  (cd "$T/ws" && env -i PATH="$PATH" GITHUB_WORKSPACE="$T/ws" GITHUB_ENV="$T/env" \
    ${LOCPATH:+LOCPATH="$LOCPATH"} ${LC_ALL:+LC_ALL="$LC_ALL"} "${extra[@]}" "$@" bash "$runner") >"$T/out" 2>&1
  got=$?
  set -e
}
RUNNERS=("$SCRIPT" "$T/pages-build.sh" "$T/pages-build-app-config.sh")

check() {
  local want="$1" policy="$2" enabled="$3" key="$4" runner
  for runner in "${RUNNERS[@]}"; do
    run "$runner" TURNSTILE_POLICY="$policy" PUBLIC_LEAD_INTAKE_ENABLED="$enabled" PUBLIC_TURNSTILE_SITE_KEY="$key"
    if [ "$got" -ne "$want" ]; then
      echo "FAIL ${runner##*/} policy=${policy} enabled=$(printf '%q' "$enabled") key=${key:+set} expected ${want} got ${got}"
      cat "$T/out"
      exit 1
    fi
  done
}

check 1 always "" ""
check 0 always "" "sitekey"
check 1 when-lead-intake-enabled true ""
check 0 when-lead-intake-enabled true "sitekey"
check 0 when-lead-intake-enabled false ""
check 1 nosuch "" "sitekey"
# The sites trim and lowercase the flag and take true, 1 or yes as on
# (.github#306, leasemate-marketing#72), so the guard must too. The run has
# no LANG (C locale).
for on in True TRUE YES Yes yes 1 " true " $'\ttrue\n' " 1"; do
  check 1 when-lead-intake-enabled "$on" ""
  check 0 when-lead-intake-enabled "$on" "sitekey"
done
# Every character JavaScript's trim() strips, taken from Node itself rather
# than from a second hand-written list: before, after and on both sides.
node -e '
for (let c = 0; c <= 0x10ffff; c++) {
  if (c >= 0xd800 && c <= 0xdfff) continue;
  const s = String.fromCodePoint(c);
  if (s.trim() === "") console.log(Buffer.from(s).toString("hex"));
}' >"$T/ws-hex"
[ "$(wc -l <"$T/ws-hex")" -ge 25 ] || { echo "FAIL: node listed too few whitespace characters: $(wc -l <"$T/ws-hex")"; exit 1; }
while read -r hex; do
  printf -v c '%b' "$(printf '%s' "$hex" | sed 's/../\\x&/g')"
  check 1 when-lead-intake-enabled "${c}true" ""
  check 1 when-lead-intake-enabled "yes${c}" ""
  check 1 when-lead-intake-enabled "${c}1${c}" ""
done <"$T/ws-hex"
# Bytes are read as UTF-8, as Node reads them, whatever the locale says:
# under a Latin-1 locale, os.environ would decode U+00A0 as two characters.
localedef -i en_US -f ISO-8859-1 "$T/locales/en_US.ISO-8859-1" 2>/dev/null \
  || { echo "FAIL: cannot build an ISO-8859-1 locale (localedef)"; exit 1; }
LOCPATH="$T/locales" LC_ALL=en_US.ISO-8859-1 check 1 when-lead-intake-enabled $'\xc2\xa0true' ""
# Characters JavaScript does not trim (U+0085, U+180E, U+200B, U+2060), so
# the site sees these as off.
for off in "" false off no 0 " " "truthy" "t rue" "y" $'\xc2\x85true' $'\xe1\xa0\x8etrue' $'\xe2\x80\x8btrue' $'\xe2\x81\xa0true'; do
  check 0 when-lead-intake-enabled "$off" ""
done

# The error says where to set the key.
run "$SCRIPT" TURNSTILE_POLICY=when-lead-intake-enabled PUBLIC_LEAD_INTAKE_ENABLED=" Yes " PUBLIC_TURNSTILE_SITE_KEY=
grep -qx '::error::Set repository variable PUBLIC_TURNSTILE_SITE_KEY (public site key only) before enabling PUBLIC_LEAD_INTAKE_ENABLED.' "$T/out" || { echo "FAIL: script error: $(cat "$T/out")"; exit 1; }
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=always PUBLIC_LEAD_INTAKE_ENABLED= PUBLIC_TURNSTILE_SITE_KEY=
grep -qx '::error::Set PUBLIC_TURNSTILE_SITE_KEY in Azure App Configuration (public site key only).' "$T/out" || { echo "FAIL: app-config error: $(cat "$T/out")"; exit 1; }

# pages-build-app-config.yml sets both keys, empty, when neither App
# Configuration nor an input did (.github#306), so a committed .env.local
# cannot turn the form on behind the guard. A key that is set, even empty,
# is left alone.
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
[ "$got" = 0 ] || { echo "FAIL: unset keys should pass: $(cat "$T/out")"; exit 1; }
[ "$(cat "$T/env")" = "$(printf '%s\n' PUBLIC_LEAD_INTAKE_ENABLED= PUBLIC_TURNSTILE_SITE_KEY=)" ] || { echo "FAIL: unset keys must be written empty to GITHUB_ENV: $(cat "$T/env")"; exit 1; }
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled PUBLIC_LEAD_INTAKE_ENABLED=
[ "$(cat "$T/env")" = "PUBLIC_TURNSTILE_SITE_KEY=" ] || { echo "FAIL: only the unset key is written: $(cat "$T/env")"; exit 1; }
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled PUBLIC_LEAD_INTAKE_ENABLED=false PUBLIC_TURNSTILE_SITE_KEY=
[ ! -s "$T/env" ] || { echo "FAIL: set keys must not be rewritten: $(cat "$T/env")"; exit 1; }
# The .env check reads node_modules/vite to know the build is on Vite 8.
mkdir -p "$T/ws/node_modules/vite"
printf '{"version":"8.3.8"}\n' >"$T/ws/node_modules/vite/package.json"
# A .env file the build would have read, with a non-empty value for a key it
# now ignores, fails. Comments, other keys and empty values do not.
printf 'export PUBLIC_LEAD_INTAKE_ENABLED=true\n' >"$T/ws/.env.local"
printf '# PUBLIC_TURNSTILE_SITE_KEY=x\nPUBLIC_TURNSTILE_SITE_KEY_OLD=x\nPUBLIC_TURNSTILE_SITE_KEY=x\nPUBLIC_TURNSTILE_SITE_KEY= # later and empty\n' >"$T/ws/.env.production"
printf 'PUBLIC_LEAD_INTAKE_ENABLED=""\n' >"$T/ws/.env"
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
[ "$got" = 1 ] || { echo "FAIL: a .env.local that sets the flag must fail: $(cat "$T/out")"; exit 1; }
grep -qx '::error::.env.local sets PUBLIC_LEAD_INTAKE_ENABLED, which this workflow does not read. Set PUBLIC_LEAD_INTAKE_ENABLED in Azure App Configuration or the workflow input, and remove it from .env.local.' "$T/out" || { echo "FAIL: missing .env.local error: $(cat "$T/out")"; exit 1; }
[ "$(grep -c '::error::' "$T/out")" = 1 ] || { echo "FAIL: a comment or another key must not fail: $(cat "$T/out")"; exit 1; }
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled PUBLIC_LEAD_INTAKE_ENABLED=false PUBLIC_TURNSTILE_SITE_KEY=
if [ "$got" != 0 ] || grep -q '::error::' "$T/out"; then echo "FAIL: a set key must not fail on .env: $(cat "$T/out")"; exit 1; fi
# The files are read as Vite 8 reads them (.github#369): node:util parseEnv,
# the later file winning, then dotenv-expand. Each file alone, with every
# other file gone, so the case runs for each of the four.
appcfg() {
  # appcfg <file> <content>: only <file> exists, holding <content>.
  rm -f "$T/ws/.env" "$T/ws/.env.local" "$T/ws/.env.production" "$T/ws/.env.production.local"
  printf '%s' "$2" >"$T/ws/$1"
  run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
}
K=PUBLIC_TURNSTILE_SITE_KEY
# Values Vite keeps (non-empty once trimmed, as the site reads them).
for f in .env .env.local .env.production .env.production.local; do
  for content in "$K=0xabc"$'\n' "$K='0xabc'" "  $K = 0xabc " "$K=0xabc # c" "export $K=0xabc" "$K=0xabc"$'\r\n' "$K=\"a"$'\n'"b\"" "$K="$'\xc2\x85' $'\r'"$K=0xabc" "PUBLIC_TURNSTILE_"$'\r'"SITE_KEY=0xabc" "export PUBLIC_TURNSTILE_SITE"$'\r'"_KEY=\"0xabc\"" "$K=\${UNSET:-0xabc}" "OTHER=y"$'\n'"$K=\$OTHER" "$K=\${LATER}"$'\n'"LATER=0xabc" "NODE_ENV=production"$'\n'"$K=\$VITE_USER_NODE_ENV" "BROWSER=x"$'\n'"$K=\$BROWSER" "BROWSER_ARGS=x"$'\n'"$K=\$BROWSER_ARGS" "$K=\\\$x"; do
    appcfg "$f" "$content"
    if [ "$got" != 1 ] || ! grep -qx "::error::$f sets $K, which this workflow does not read. Set $K in Azure App Configuration or the workflow input, and remove it from $f." "$T/out"; then
      echo "FAIL: $f with $(printf '%q' "$content") must fail: $(cat "$T/out")"; exit 1
    fi
  done
done
# What Vite does not set, or sets empty once trimmed (#369 lists the ones
# the old dotenv model got wrong).
for content in "$K=" "$K=''" "$K= # none" $'\xef\xbb\xbf'"$K=0xabc" "export"$'\t'"$K=0xabc" "$K: 0xabc" "$K=\"\"x" "$K='' ''" "$K=\$UNSET" "$K="$'\xc2\xa0' "$K="$'\xe3\x80\x80' "$K="$'\v' "$K="$'\f' "# $K=0xabc" "OTHER=\${$K}" "$K=\${OTHER:+z}"; do
  appcfg .env.production.local "$content"
  [ "$got" = 0 ] || { echo "FAIL: $(printf '%q' "$content") sets nothing and must pass: $(cat "$T/out")"; exit 1; }
done
# A lone CR does not end a line for parseEnv: it is dropped, so a key after
# one joins the previous value (OTHER=1K=...) and is not set.
appcfg .env "OTHER=1"$'\r'"$K=0xabc"
[ "$got" = 0 ] || { echo "FAIL: a key after a lone CR is not set and must pass: $(cat "$T/out")"; exit 1; }
# The later file wins: an empty value in .env.production.local hides .env's.
rm -f "$T/ws/.env.local" "$T/ws/.env.production"
printf '%s\n' "$K=0xabc" >"$T/ws/.env"
printf '%s\n' "$K=" >"$T/ws/.env.production.local"
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
[ "$got" = 0 ] || { echo "FAIL: a later empty value wins and must pass: $(cat "$T/out")"; exit 1; }
# $VAR sees the build's variables, not this step's own.
appcfg .env "$K=\${TURNSTILE_POLICY}\${KEY}"
[ "$got" = 0 ] || { echo "FAIL: the step's own variables must not expand: $(cat "$T/out")"; exit 1; }
appcfg .env "$K=\${PREVIEW_BASE_PATH}"
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled PREVIEW_BASE_PATH=/pr-1/
[ "$got" = 1 ] || { echo "FAIL: PREVIEW_BASE_PATH must expand as in the build: $(cat "$T/out")"; exit 1; }
# An older Vite reads the files with dotenv, which the check does not model:
# a warning, only when a file names the key. A value it would lose still
# fails.
vite_warned() {
  # vite_warned <version shown> <exit wanted>
  if [ "$got" != "$2" ] || ! grep -qx "::warning::$K appears in .env, which this workflow checks as Vite 8 reads them, but the build's Vite is $1. Lines only its dotenv reader takes are not checked." "$T/out"; then
    echo "FAIL: Vite $1 must warn (exit $2): $(cat "$T/out")"; exit 1
  fi
}
# A version that is not one is not echoed: a bare CR would end the runner's
# line and start a workflow command.
printf '%s\n' '{"version":"7\r::notice::x"}' >"$T/ws/node_modules/vite/package.json"
appcfg .env "$K="
vite_warned unknown 0
if grep -q '^::notice::' "$T/out" || grep -q $'\r' "$T/out"; then echo "FAIL: the version must not reach the output raw: $(cat -A "$T/out")"; exit 1; fi
for v in '{"version":"7.1.0"}' '{}' ''; do
  if [ -n "$v" ]; then printf '%s\n' "$v" >"$T/ws/node_modules/vite/package.json"; else rm -f "$T/ws/node_modules/vite/package.json"; fi
  shown="not installed"; [ "$v" = '{"version":"7.1.0"}' ] && shown=7.1.0
  appcfg .env "$K="
  vite_warned "$shown" 0
  appcfg .env "$K=0xabc"
  vite_warned "$shown" 1
  grep -q "^::error::.env sets $K," "$T/out" || { echo "FAIL: a lost value must still fail on Vite $shown: $(cat "$T/out")"; exit 1; }
done
appcfg .env "PUBLIC_SITE_URL=https://example.test"
if [ "$got" != 0 ] || [ -s "$T/out" ]; then echo "FAIL: a .env without the key needs no Vite and no warning: $(cat "$T/out")"; exit 1; fi
# Astro's own Vite is the one the build loads (pnpm keeps it out of the
# top-level node_modules), ahead of the project's.
mkdir -p "$T/ws/node_modules/astro/node_modules/vite"
printf '{"name":"astro","version":"7.4.12"}\n' >"$T/ws/node_modules/astro/package.json"
printf '{"version":"8.3.8"}\n' >"$T/ws/node_modules/astro/node_modules/vite/package.json"
appcfg .env "$K="
if [ "$got" != 0 ] || grep -q '::warning::' "$T/out"; then echo "FAIL: Astro's Vite 8 must be found: $(cat "$T/out")"; exit 1; fi
# A Vite build (astro build too) sets NODE_ENV=production before loadEnv.
appcfg .env "$K=\${NODE_ENV:+0xabc}"
grep -q "^::error::.env sets $K," "$T/out" || { echo "FAIL: NODE_ENV is production under astro: $(cat "$T/out")"; exit 1; }
appcfg .env "NODE_ENV=development"$'\n'"$K=\${NODE_ENV:+0xabc}"
grep -q "^::error::.env sets $K," "$T/out" || { echo "FAIL: a NODE_ENV in .env still expands: $(cat "$T/out")"; exit 1; }
printf '{"version":"8.3.8"}\n' >"$T/ws/node_modules/vite/package.json"
printf '{"version":"7.3.0"}\n' >"$T/ws/node_modules/astro/node_modules/vite/package.json"
appcfg .env "$K="
vite_warned 7.3.0 0
rm -rf "${T:?}/ws/node_modules/astro"
appcfg .env "$K=\${NODE_ENV:+0xabc}"
grep -q "^::error::.env sets $K," "$T/out" || { echo "FAIL: NODE_ENV is production in a plain Vite build too: $(cat "$T/out")"; exit 1; }
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled NODE_ENV=test
grep -q "^::error::.env sets $K," "$T/out" || { echo "FAIL: a runner NODE_ENV is kept: $(cat "$T/out")"; exit 1; }
# The other unset key is empty in the build, so $VAR sees it empty here too.
appcfg .env "PUBLIC_LEAD_INTAKE_ENABLED=true"$'\n'"$K=\${PUBLIC_LEAD_INTAKE_ENABLED:+0xabc}"
if [ "$(grep -c '^::error::' "$T/out")" != 1 ] || ! grep -q "^::error::.env sets PUBLIC_LEAD_INTAKE_ENABLED," "$T/out"; then echo "FAIL: only the flag is lost; the key expands against an empty flag: $(cat "$T/out")"; exit 1; fi
run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled PUBLIC_LEAD_INTAKE_ENABLED=true PUBLIC_TURNSTILE_SITE_KEY=0xkey
[ "$got" = 0 ] || { echo "FAIL: set keys are not checked: $(cat "$T/out")"; exit 1; }
# A Node without parseEnv is named in a warning, and the files go unchecked.
printf 'require("node:util").parseEnv = undefined;\n' >"$T/noparse.js"
mkdir -p "$T/oldnode"
printf '#!/bin/sh\nexec %s -r %s "$@"\n' "$(command -v node)" "$T/noparse.js" >"$T/oldnode/node"
chmod +x "$T/oldnode/node"
printf '%s\n' "$K=x" >"$T/ws/.env"
PATH="$T/oldnode:$PATH" run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
if [ "$got" != 0 ] || ! grep -q "^::warning::$K appears in .env, but this job's Node (v[0-9.]*) has no node:util parseEnv (Node 20.12 or later), so the files are not checked.$" "$T/out"; then echo "FAIL: a Node without parseEnv must be named: $(cat "$T/out")"; exit 1; fi
rm -f "$T/ws/.env"
# A parser that crashes (exit 1, as node does on a throw) fails rather than
# passing.
mkdir -p "$T/crash"
# shellcheck disable=SC2016 # the stub expands these, not this script
printf '#!/bin/sh\n[ "$1" = -e ] && exit 1\nexec %s "$@"\n' "$(command -v node)" >"$T/crash/node"
chmod +x "$T/crash/node"
printf '%s\n' "$K=0xabc" >"$T/ws/.env"
printf '%s\n' "$K=" >"$T/ws/.env.production.local"
PATH="$T/crash:$PATH" run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
if [ "$got" != 1 ] || ! grep -q '^::error::Could not read .env .env.production.local (exit 1)\.$' "$T/out"; then echo "FAIL: a parser crash must fail: $(cat "$T/out")"; exit 1; fi
rm -f "$T/ws/.env.local" "$T/ws/.env.production" "$T/ws/.env.production.local" "$T/ws/.env"
echo "check-turnstile-policy: all cases passed"
