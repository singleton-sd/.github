#!/usr/bin/env bash
# .github#197: inputs quoted in ::error:: messages are encoded for the
# workflow command (% as %25, CR as %0D, LF as %0A), so a CR or LF in an
# input cannot end the message and start another command such as
# ::stop-commands::.
# 1. Every fail() helper in scripts/*.sh that prints ::error:: encodes its
#    message (run in isolation with %, CR and LF).
# 2. Scripts that print an input in a direct echo encode it too.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
failures=0
bad() { echo "FAIL: $1" >&2; failures=$((failures + 1)); }

msg=$'a%b\rc\nd::stop-commands::x'
want='::error::a%25b%0Dc%0Ad::stop-commands::x'

# fn_body <name> <file>: the function's text, up to its closing brace.
fn_body() {
  awk -v fn="$1" '$0 ~ "^"fn"\\(\\) *\\{" {on=1} on {print} on && /^}/ {exit}' "$2"
}

helpers=0
for script in "$ROOT"/scripts/*.sh; do
  case "$script" in *.test.sh) continue ;; esac
  # Helpers named fail() or <prefix>_fail() whose body prints ::error::.
  while IFS= read -r fn; do
    body="$(fn_body "$fn" "$script")"
    grep -q '::error::' <<<"$body" || continue
    # A helper that calls the script's encode() gets it too.
    if grep -q '^encode() *{' "$script"; then
      body="$(fn_body encode "$script")"$'\n'"${body}"
    fi
    helpers=$((helpers + 1))
    name="$(basename "$script"):${fn}"
    set +e
    bash -c "${body}"$'\n'"${fn} \"\$1\"" _ "$msg" >"$T/out" 2>"$T/err"
    code=$?
    set -e
    got="$(cat "$T/out" "$T/err")"
    if [ "$code" -eq 0 ]; then
      bad "${name}: did not exit non-zero"
    elif [ "$got" != "$want" ]; then
      bad "${name}: want '${want}', got: $(printf '%s' "$got" | cat -A)"
    else
      echo "OK ${name}"
    fi
  done < <(grep -oE '^[A-Za-z_]*fail\(\) *\{' "$script" | sed -E 's/\(\).*//')
done
[ "$helpers" -ge 15 ] || bad "found only ${helpers} fail() helpers; the scan is broken"

# expect <name> <want-substring> <script> [VAR=value ...]
expect() {
  local name="$1" want_sub="$2" script="$3"
  shift 3
  set +e
  env "$@" bash "$ROOT/scripts/${script}" >"$T/out" 2>&1
  local code=$?
  set -e
  if [ "$code" -eq 0 ]; then
    bad "${name}: unexpectedly passed"
  elif LC_ALL=C grep -q $'\r' "$T/out" || grep -q '^::stop-commands::' "$T/out"; then
    bad "${name}: a raw CR or a second command reached the log: $(cat -A "$T/out")"
  elif ! grep -qF -- "$want_sub" "$T/out"; then
    bad "${name}: want '${want_sub}', got: $(cat -A "$T/out")"
  else
    echo "OK ${name}"
  fi
}
expect "app-verify-merge-ref pr_number" "got '1%0D%0A::stop-commands::x%25'" \
  app-verify-merge-ref.sh PR_NUMBER=$'1\r\n::stop-commands::x%'
expect "check-turnstile-policy turnstile_policy" "Unknown turnstile_policy 'x%0D%0A::stop-commands::y%25'" \
  check-turnstile-policy.sh TURNSTILE_POLICY=$'x\r\n::stop-commands::y%'
expect "template-version-check template_version_check" "got 'a/b%0D%0A::stop-commands::x%25'" \
  template-version-check.sh TEMPLATE_REPO=$'a/b\r\n::stop-commands::x%'

# pages-build.yml keeps an inline copy of check-turnstile-policy.sh: run
# that step's script the same way.
python3 -I - "$ROOT/.github/workflows/pages-build.yml" "$T/turnstile-inline.sh" <<'PY' || bad "could not extract the turnstile step from pages-build.yml"
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
runs = [step["run"] for job in doc["jobs"].values() for step in job.get("steps", [])
        if "Unknown turnstile_policy" in step.get("run", "")]
if len(runs) != 1:
    sys.exit(f"expected one turnstile step, found {len(runs)}")
open(sys.argv[2], "w", encoding="utf-8").write("set -euo pipefail\n" + runs[0])
PY
set +e
TURNSTILE_POLICY=$'x\r\n::stop-commands::y%' bash "$T/turnstile-inline.sh" >"$T/out" 2>&1
code=$?
set -e
if [ "$code" -eq 0 ] || LC_ALL=C grep -q $'\r' "$T/out" ||
  ! grep -qF "Unknown turnstile_policy 'x%0D%0A::stop-commands::y%25'" "$T/out"; then
  bad "pages-build.yml turnstile step: $(cat -A "$T/out")"
else
  echo "OK pages-build.yml turnstile step"
fi

if [ "$failures" -ne 0 ]; then
  echo "workflow-command-escape: ${failures} failure(s)" >&2
  exit 1
fi
echo "workflow-command-escape: ${helpers} helpers, 3 direct messages and the pages-build.yml turnstile step encode their inputs"
