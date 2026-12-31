#!/usr/bin/env bash
# Runs app-verify.yml's "Image must refuse to start without configuration"
# step (.github#457) against images that pass and fail it: with a stand-in
# for docker and, in CI, with the real one.
# Also scripts/app-verify-redis-server.sh with the stand-in.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL $1"; exit 1; }

python3 -I - "$root/.github/workflows/app-verify.yml" "$tmp/step.sh" <<'PY'
import sys, yaml
jobs = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))["jobs"]
NAME = "Image must refuse to start without configuration"
IF = "${{ inputs.image_smoke && inputs.image_smoke_fail_text != '' }}"
runs = set()
for name, job in jobs.items():
    if not name.startswith("verify"):
        continue
    names = [s.get("name") for s in job["steps"]]
    # A skipped step is green, so check that it runs, and on the fresh image.
    if names.count(NAME) != 1 or names[names.index(NAME) - 1] != "Arm64 image smoke (no publish)":
        sys.exit(f"FAIL {name} must run the step once, right after the image smoke")
    step = job["steps"][names.index(NAME)]
    if step.get("if") != IF or "continue-on-error" in step:
        sys.exit(f"FAIL {name}: wrong condition on the step: {step.get('if')}")
    runs.add(step["run"])
if len(runs) != 1:
    sys.exit(f"FAIL expected one version of the step, found {len(runs)}")
open(sys.argv[2], "w", encoding="utf-8").write(runs.pop())
PY
# The runner's own architecture, a short wait and one image per case.
platform="linux/$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')"
# shellcheck disable=SC2016 # literal text of the step
sed -i -e "s|linux/arm64|${platform}|" -e 's/timeout 120/timeout 5/' -e 's/app-verify-smoke:local/"app-verify-fail-test:${CASE}"/' "$tmp/step.sh"
# shellcheck disable=SC2016 # literal text of the step
for want in "$platform" 'timeout 5' '${CASE}'; do grep -qF -- "$want" "$tmp/step.sh" || fail "the step has no '$want' after the edit"; done

run_case() { # case, code, text, expected exit, expected output
  local out rc=0
  out="$(PATH="$bin$PATH" CASE="$1" FAIL_CODE="$2" FAIL_TEXT="$3" bash "$tmp/step.sh" 2>&1)" || rc=$?
  [ "$rc" -eq "$4" ] || fail "$mode $1: exit $rc, expected $4: $out"
  grep -qF -- "$5" <<<"$out" || fail "$mode $1: no '$5' in: $out"
}
cases() {
  run_case refuses 3 'APP_NAME must be set' 0 'OK the image refuses'
  run_case refuses 1 'APP_NAME must be set' 1 'exited with 3, expected image_smoke_fail_code 1'
  run_case refuses 3 'OTHER must be set' 1 'does not contain image_smoke_fail_text'
  run_case refuses 3 'APP.NAME must be set' 1 'does not contain image_smoke_fail_text'
  run_case starts 3 'APP_NAME must be set' 1 'exited with 0, expected'
  run_case hangs 3 'APP_NAME must be set' 1 'did not exit within'
  # Docker's own error is not the image's exit code (127 here).
  local out rc=0
  out="$(PATH="$bin$PATH" CASE=broken FAIL_CODE=127 FAIL_TEXT=missing-command bash "$tmp/step.sh" 2>&1)" || rc=$?
  [ "$rc" -ne 0 ] || fail "$mode broken: passed: $out"
}

mkdir "$tmp/bin"
cat > "$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
# Stand-in: the "container id" is the name of the case.
echo "$*" >> "$DOCKER_LOG"
for last; do :; done
case "$1" in
  pull) echo pulled ;;
  create) echo "${last##*:}" ;;
  cp) printf '#!/bin/sh\necho "Redis server v=8.2.0 $*"\n' > "$last" ;;
  start) [ "$2" != broken ] || { echo "exec: missing-command: not found" >&2; exit 127; } ;;
  wait) case "$2" in refuses|noisy) echo 3 ;; starts) echo 0 ;; broken) echo 127 ;; hangs) exec sleep 30 ;; esac ;;
  logs) case "$last" in refuses) echo "APP_NAME must be set" >&2 ;; noisy) printf '::set-output name=x::y' ;; *) echo hello ;; esac ;;
  rm) ;;
  *) echo "unexpected: $*" >&2; exit 64 ;;
esac
SH
chmod +x "$tmp/bin/docker"
mode=stand-in
bin="$tmp/bin:"
export DOCKER_LOG="$tmp/docker.log"
cases
# The image's output can't run commands or swallow the step's own error.
out="$(PATH="$bin$PATH" CASE=noisy FAIL_CODE=3 FAIL_TEXT=missing bash "$tmp/step.sh" 2>&1)" && fail "noisy: passed"
stop="$(sed -n 's/^::stop-commands::\([0-9a-f-]\{36\}\)$/\1/p' <<<"$out")"
[ -n "$stop" ] && [ "$(sed -n "/^::stop-commands::${stop}\$/,/^::${stop}::\$/p" <<<"$out")" = "::stop-commands::${stop}
::set-output name=x::y
::${stop}::" ] || fail "noisy: the image's output is not between stop and resume: $out"
[[ "$out" == *$'\n::error::'* ]] || fail "noisy: no error on a line of its own: $out"
if grep '^create ' "$DOCKER_LOG" | grep -vF -- '--pull never' || grep '^create ' "$DOCKER_LOG" | grep -vF -- '--network none'; then fail "created with a pull or a network"; fi

mkdir "$tmp/runner"
: > "$tmp/path"
PATH="$bin$PATH" RUNNER_TEMP="$tmp/runner" GITHUB_PATH="$tmp/path" bash "$root/scripts/app-verify-redis-server.sh" | grep -q 'v=8.2.0 --version' || fail "redis-server was not run once"
[ "$(cat "$tmp/path")" = "$tmp/runner/redis-server-bin" ] && [ -x "$tmp/runner/redis-server-bin/redis-server" ] || fail "redis-server is not on PATH"
# -v: with the volumes the image declares (.github#493).
[ "$(grep -c '^create ' "$DOCKER_LOG")" -eq "$(grep -c '^rm -fv ' "$DOCKER_LOG")" ] || fail "a container or its volume was not removed"
grep -Eq '^REDIS_IMAGE="redis:8\.2-bookworm@sha256:[0-9a-f]{64}"$' "$root/scripts/app-verify-redis-server.sh" || fail "the redis-server image is not pinned by digest"
echo "OK image fail check and redis-server (stand-in)"

if [ -z "${CI:-}" ]; then
  echo "SKIP the real docker: it runs in CI only"
  exit 0
fi
mode=docker
bin=
busybox="$(sed -n 's/^FROM \(busybox:[^ ]*@sha256:[0-9a-f]*\)$/\1/p' "$root/tests/fixtures/app-image/Dockerfile")"
[ -n "$busybox" ] || fail "no pinned busybox in the app-image fixture"
image() { # case, command as JSON
  printf 'FROM %s\nVOLUME /data\nUSER 10001\nCMD %s\n' "$busybox" "$2" | docker build --quiet -t "app-verify-fail-test:$1" - >/dev/null
}
image refuses '["sh", "-c", "echo APP_NAME must be set >&2; exit 3"]'
image starts '["echo", "hello"]'
image hangs '["sleep", "60"]'
image broken '["missing-command"]'
volumes="$(docker volume ls -q | sort)"
cases
mkdir "$tmp/runner-docker"
RUNNER_TEMP="$tmp/runner-docker" GITHUB_PATH="$tmp/path" bash "$root/scripts/app-verify-redis-server.sh" | grep -q '^Redis server v=8\.2\.' || fail "docker: no redis-server 8.2"
[ "$(docker volume ls -q | sort)" = "$volumes" ] || fail "docker: a volume was left"
left="$(docker ps -aq --filter 'ancestor=app-verify-fail-test:refuses' --filter 'ancestor=app-verify-fail-test:starts' --filter 'ancestor=app-verify-fail-test:broken' --filter 'ancestor=app-verify-fail-test:hangs')"
[ -z "$left" ] || fail "containers left: $left"
docker image rm -f app-verify-fail-test:{refuses,starts,hangs,broken} >/dev/null
echo "OK image fail check and redis-server (docker)"
