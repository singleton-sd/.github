#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/check-turnstile-policy.sh"
T="$(mktemp -d)"
mkdir -p "$T/locales"
trap 'rm -rf "$T"' EXIT

# The workflows keep their own copies of the guard (.github#306): run every
# case against both steps too, and require the same flag block in all three.
python3 -I - "$ROOT" "$T" <<'PY'
import sys, yaml, re
root, out = sys.argv[1], sys.argv[2]
steps = {
    "pages-build": ("pages-build.yml", "Require Turnstile site key"),
    "pages-build-app-config": ("pages-build-app-config.yml", "Require Turnstile site key from App Configuration"),
}
def block(text, where):
    m = re.search(r"^ *# BEGIN lead-intake-flag\n(.*?)^ *# END lead-intake-flag$", text, re.S | re.M)
    assert m, f"{where}: no lead-intake-flag block"
    return "\n".join(l.strip() for l in m.group(1).splitlines())
want = block(open(f"{root}/scripts/check-turnstile-policy.sh").read(), "check-turnstile-policy.sh")
for key, (wf, name) in steps.items():
    doc = yaml.safe_load(open(f"{root}/.github/workflows/{wf}"))
    found = [s for j in doc["jobs"].values() for s in j.get("steps", []) if s.get("name") == name]
    assert len(found) == 1, (wf, name, len(found))
    run = found[0]["run"]
    assert block(run, wf) == want, f"{wf}: the lead-intake-flag block differs from check-turnstile-policy.sh"
    open(f"{out}/{key}.sh", "w").write(run)
PY

check() {
  local want="$1" policy="$2" enabled="$3" key="$4" runner
  for runner in "$SCRIPT" "$T/pages-build.sh" "$T/pages-build-app-config.sh"; do
    set +e
    env -i PATH="$PATH" ${LOCPATH:+LOCPATH="$LOCPATH"} ${LC_ALL:+LC_ALL="$LC_ALL"} TURNSTILE_POLICY="$policy" PUBLIC_LEAD_INTAKE_ENABLED="$enabled" PUBLIC_TURNSTILE_SITE_KEY="$key" \
      bash "$runner" >"$T/out" 2>&1
    local got=$?
    set -e
    if [ "$got" -ne "$want" ]; then
      echo "FAIL ${runner##*/} policy=${policy} enabled='${enabled}' key=${key:+set} expected ${want} got ${got}"
      cat "$T/out"
      exit 1
    fi
  done
  echo "OK policy=${policy} enabled='${enabled}' key=${key:+set} exit ${want}"
}

check 1 always "" ""
check 0 always "" "sitekey"
check 1 when-lead-intake-enabled true ""
check 0 when-lead-intake-enabled true "sitekey"
check 0 when-lead-intake-enabled false ""
check 1 nosuch "" "sitekey"
# The sites trim and lowercase the flag and take true, 1 or yes as on
# (.github#306, leasemate-marketing#72), so the guard must too.
# JavaScript's trim() also strips Unicode spaces (no-break space, BOM, em
# space, ideographic space), and the run has no LANG (C locale).
for on in True TRUE YES Yes yes 1 " true " $'\ttrue\n' " 1" $'\xc2\xa0true' $'\xef\xbb\xbfyes' $'\xe2\x80\x83true\xe3\x80\x80' $'\vtrue\f\r'; do
  check 1 when-lead-intake-enabled "$on" ""
  check 0 when-lead-intake-enabled "$on" "sitekey"
done
# Bytes are read as UTF-8, as Node reads them, whatever the locale says:
# under a Latin-1 locale, os.environ would decode U+00A0 as two characters.
localedef -i en_US -f ISO-8859-1 "$T/locales/en_US.ISO-8859-1" 2>/dev/null \
  || { echo "FAIL: cannot build an ISO-8859-1 locale (localedef)"; exit 1; }
LOCPATH="$T/locales" LC_ALL=en_US.ISO-8859-1 check 1 when-lead-intake-enabled $'\xc2\xa0true' ""
# U+0085 and U+200B are not trimmed by JavaScript, so the site sees these as off.
for off in "" false off no 0 " " "truthy" "t rue" "y" $'\xc2\x85true' $'\xe2\x80\x8btrue'; do
  check 0 when-lead-intake-enabled "$off" ""
done
check 1 when-lead-intake-enabled " Yes " ""
grep -q '^::error::Set .*PUBLIC_TURNSTILE_SITE_KEY' "$T/out" || { echo "FAIL: missing site-key error: $(cat "$T/out")"; exit 1; }
echo "check-turnstile-policy: all cases passed"
