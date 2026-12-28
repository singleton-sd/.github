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
# dotenv also reads KEY: value, quoted values and a first line behind a BOM.
# Also a lone CR line end, and a value of U+0085 (not JavaScript whitespace).
for line in 'PUBLIC_TURNSTILE_SITE_KEY: 0xabc' $'\xef\xbb\xbfPUBLIC_TURNSTILE_SITE_KEY=0xabc' "PUBLIC_TURNSTILE_SITE_KEY='0xabc'" $'PUBLIC_TURNSTILE_SITE_KEY=0xabc\r' $'PUBLIC_TURNSTILE_SITE_KEY=0xabc\rOTHER=1' $'PUBLIC_TURNSTILE_SITE_KEY= \xc2\x85'; do
  rm -f "$T/ws/.env.local" "$T/ws/.env"; printf '%s\n' "$line" >"$T/ws/.env.production.local"
  run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
  if [ "$got" != 1 ] || ! grep -q '^::error::.env.production.local sets PUBLIC_TURNSTILE_SITE_KEY,' "$T/out"; then echo "FAIL: $(printf '%q' "$line") must fail: $(cat "$T/out")"; exit 1; fi
done
for line in 'PUBLIC_TURNSTILE_SITE_KEY=' "PUBLIC_TURNSTILE_SITE_KEY=''" 'PUBLIC_TURNSTILE_SITE_KEY= # none'; do
  printf '%s\n' "$line" >"$T/ws/.env.production.local"
  run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
  [ "$got" = 0 ] || { echo "FAIL: $(printf '%q' "$line") loses nothing and must pass: $(cat "$T/out")"; exit 1; }
done
# A parser that crashes (exit 1, as Python does) fails rather than passing.
mkdir -p "$T/crash"
# shellcheck disable=SC2016 # the stub expands these, not this script
printf '#!/bin/sh\n[ -n "${KEY:-}" ] && exit 1\nexec %s "$@"\n' "$(command -v python3)" >"$T/crash/python3"
chmod +x "$T/crash/python3"
PATH="$T/crash:$PATH" run "$T/pages-build-app-config.sh" TURNSTILE_POLICY=when-lead-intake-enabled
if [ "$got" != 1 ] || ! grep -q '^::error::Could not read .env[a-z.]* (exit 1)' "$T/out"; then echo "FAIL: a parser crash must fail: $(cat "$T/out")"; exit 1; fi
rm -f "$T/ws/.env.local" "$T/ws/.env.production" "$T/ws/.env.production.local" "$T/ws/.env"
echo "check-turnstile-policy: all cases passed"
