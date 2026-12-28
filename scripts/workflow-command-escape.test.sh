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
# Every case runs from an empty environment, so in self-ci the job's tokens
# and runner files (GITHUB_ENV, GITHUB_OUTPUT, ...) never reach the code
# under test (.github#248).
mkdir -p "$T/home"
clean() { env -i PATH="$PATH" HOME="$T/home" LANG=C.UTF-8 "$@"; }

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
    clean bash -c "${body}"$'\n'"${fn} \"\$1\"" _ "$msg" >"$T/out" 2>"$T/err"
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
  clean "$@" bash "$ROOT/scripts/${script}" >"$T/out" 2>&1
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

# Inline steps in workflows and composite actions (.github#197, #207, #216).
# extract_step <file> <marker> <out>: the run script of the one step whose
# run contains <marker> (jobs.*.steps or a composite's runs.steps).
extract_step() {
  python3 -I - "$ROOT/$1" "$2" "$3" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for job in (doc.get("jobs") or {}).values() for s in job.get("steps", [])]
steps += (doc.get("runs") or {}).get("steps", [])
runs = [s["run"] for s in steps if sys.argv[2] in s.get("run", "")]
if len(runs) != 1:
    sys.exit(f"expected one step with {sys.argv[2]!r}, found {len(runs)}")
open(sys.argv[3], "w", encoding="utf-8").write("set -euo pipefail\n" + runs[0])
PY
}

# step <name> <exit-code> <file> <marker> <want-substring> [VAR=value ...]:
# run that step in a scratch directory with the given environment. It must
# exit with <exit-code> (so the check still stops the step), and its log
# must hold the encoded value, with no raw CR and no second command.
# The step starts from an empty environment (env -i): in self-ci the job's
# GITHUB_ENV, GITHUB_PATH and GITHUB_STATE files and its tokens must not
# reach a case that falls through into the rest of its step (.github#248).
# Those files point under $T instead (run_step).
# run_step <script> [VAR=value ...]: run a step script as step() does, in
# $T/work with an empty environment plus the runner files under $T.
run_step() {
  local script="$1"
  shift
  rm -rf "$T/work" "$T/runner" && mkdir -p "$T/work/caller" "$T/runner"
  (cd "$T/work" && clean \
    GITHUB_OUTPUT="$T/gh-output" GITHUB_STEP_SUMMARY="$T/gh-summary" \
    GITHUB_ENV="$T/gh-env" GITHUB_PATH="$T/gh-path" GITHUB_STATE="$T/gh-state" \
    RUNNER_TEMP="$T/runner" GITHUB_WORKSPACE="$T/work" GITHUB_REPOSITORY=o/r GITHUB_REF=refs/heads/main "$@" \
    bash "$script")
}

# The isolation itself: the job's runner files and tokens stay out.
cat >"$T/probe.sh" <<'PROBE'
set -u
printf '%s|%s|%s|%s|%s|%s\n' "$GITHUB_ENV" "$GITHUB_PATH" "$GITHUB_STATE" "${GH_TOKEN-unset}" "${GITHUB_TOKEN-unset}" "${ACTIONS_ID_TOKEN_REQUEST_TOKEN-unset}"
PROBE
got="$(GITHUB_ENV=/real/env GITHUB_PATH=/real/path GITHUB_STATE=/real/state GH_TOKEN=secret-gh \
  GITHUB_TOKEN=secret-github ACTIONS_ID_TOKEN_REQUEST_TOKEN=secret-oidc run_step "$T/probe.sh" 2>&1)" || true
if [ "$got" = "$T/gh-env|$T/gh-path|$T/gh-state|unset|unset|unset" ]; then
  echo "OK step() isolates the environment"
else
  bad "step() leaks the caller's environment: ${got}"
fi

inline=0
step() {
  local name="$1" want_code="$2" file="$3" marker="$4" want_sub="$5" code
  shift 5
  inline=$((inline + 1))
  if ! extract_step "$file" "$marker" "$T/step.sh" 2>"$T/out"; then
    bad "${name}: $(cat "$T/out")"
    return
  fi
  set +e
  run_step "$T/step.sh" "$@" >"$T/out" 2>&1
  code=$?
  set -e
  if [ "$code" -ne "$want_code" ]; then
    bad "${name}: exited ${code}, want ${want_code}: $(cat -A "$T/out")"
  elif LC_ALL=C grep -q $'\r' "$T/out" || grep -q '^::stop-commands::' "$T/out"; then
    bad "${name}: a raw CR or a second command reached the log: $(cat -A "$T/out")"
  elif ! grep -qF -- "$want_sub" "$T/out"; then
    bad "${name}: want '${want_sub}', got: $(cat -A "$T/out")"
  else
    echo "OK ${name}"
  fi
}
v=$'x\r\n::stop-commands::y%'
enc='x%0D%0A::stop-commands::y%25'
W=.github/workflows

# pages-build.yml and pages-build-app-config.yml keep inline copies of
# check-turnstile-policy.sh.
step "pages-build.yml turnstile_policy" 1 "$W/pages-build.yml" "Unknown turnstile_policy" \
  "::error::Unknown turnstile_policy '${enc}'" TURNSTILE_POLICY="$v"
step "pages-build-app-config.yml turnstile_policy" 1 "$W/pages-build-app-config.yml" "Unknown turnstile_policy" \
  "::error::Unknown turnstile_policy '${enc}'" TURNSTILE_POLICY="$v"
step "pages-deploy.yml mode" 1 "$W/pages-deploy.yml" "mode must be production or preview" \
  "::error::mode must be production or preview, got '${enc}'." \
  REPOSITORY= PREVIEW_UMBRELLA=pr-preview MODE="$v"
step "pages-deploy.yml preview_action" 1 "$W/pages-deploy.yml" "mode must be production or preview" \
  "::error::preview_action must be deploy or remove, got '${enc}'." \
  REPOSITORY= PREVIEW_UMBRELLA=pr-preview MODE=preview PREVIEW_ACTION="$v"
step "pages-deploy-production.yml artifact_name" 1 "$W/pages-deploy-production.yml" "artifact_name may only contain" \
  "(got '${enc}')." DRY_RUN=true ARTIFACT_NAME="$v"
step "assets-publish.yml tag" 1 "$W/assets-publish.yml" "tag must be vX.Y.Z" \
  "::error::tag must be vX.Y.Z (got '${enc}')." DRY_RUN=false DEFAULT_BRANCH=main TAG="$v"
step "assets-publish-github-packages.yml tag" 1 "$W/assets-publish-github-packages.yml" "tag must be vX.Y.Z" \
  "::error::tag must be vX.Y.Z (got '${enc}')." DRY_RUN=false DEFAULT_BRANCH=main TAG="$v"
step "assets-build action dist_path (absolute)" 1 actions/assets-build/action.yml "dist_path must stay inside" \
  "::error::dist_path must stay inside working_directory (got '/${enc}')." DIST_PATH="/$v"
step "assets-build action dist_path (missing)" 1 actions/assets-build/action.yml "dist_path must stay inside" \
  "::error::${enc} does not exist after pnpm run build." DIST_PATH="$v"
step "commitlint.yml from" 1 "$W/commitlint.yml" "must be a commit SHA or ref name" \
  "::error::from must be a commit SHA or ref name (got '${enc}')." FROM="$v" TO=HEAD
# fix_commands is read line by line, so only a CR (and %) can reach the
# ::group:: and ::notice:: lines. The command is a comment after false.
fix=$'false #a\r::stop-commands::b%'
step "autofix.yml fix_commands ::group::" 0 "$W/autofix.yml" "fix_commands is empty" \
  "::group::false #a%0D::stop-commands::b%25" WORKING_DIRECTORY=. FIX_COMMANDS="$fix"
step "autofix.yml fix_commands ::notice::" 0 "$W/autofix.yml" "fix_commands is empty" \
  "::notice::'false #a%0D::stop-commands::b%25' exited 1" WORKING_DIRECTORY=. FIX_COMMANDS="$fix"

# One-line fail() helpers in workflow and composite steps encode their
# message too: run each in isolation, as the scripts/*.sh scan above does.
python3 -I - "$ROOT" "$T/inline-fail" <<'PY' || bad "could not list the inline fail() helpers"
import pathlib, sys, yaml
root = pathlib.Path(sys.argv[1])
out = []
for f in sorted(root.glob(".github/workflows/*.yml")) + sorted(root.glob("actions/*/action.yml")):
    doc = yaml.safe_load(f.read_text(encoding="utf-8"))
    steps = [s for job in (doc.get("jobs") or {}).values() for s in job.get("steps", [])]
    steps += (doc.get("runs") or {}).get("steps", [])
    for s in steps:
        for line in s.get("run", "").splitlines():
            if line.strip().startswith("fail() {") and "::error::" in line:
                out.append(f"{f.relative_to(root)}\t{line.strip()}")
pathlib.Path(sys.argv[2]).write_text("".join(o + "\n" for o in out), encoding="utf-8")
PY
inline_fail=0
while IFS=$'\t' read -r file def; do
  inline_fail=$((inline_fail + 1))
  set +e
  # shellcheck disable=SC2016 # $1 expands in the child bash, not here.
  clean bash -c "${def}"$'\n''fail "$1"' _ "$msg" >"$T/out" 2>&1
  code=$?
  set -e
  if [ "$code" -eq 0 ] || [ "$(cat "$T/out")" != "$want" ]; then
    bad "${file} inline fail(): $(cat -A "$T/out")"
  else
    echo "OK ${file} inline fail()"
  fi
done <"$T/inline-fail"
[ "$inline_fail" -ge 2 ] || bad "found only ${inline_fail} inline fail() helpers; the scan is broken"

if [ "$failures" -ne 0 ]; then
  echo "workflow-command-escape: ${failures} failure(s)" >&2
  exit 1
fi
echo "workflow-command-escape: ${helpers} helpers, 3 direct messages, ${inline} inline steps and ${inline_fail} inline fail() helpers encode their inputs"
