#!/usr/bin/env bash
# Every job in a shared (caller-facing) workflow routes by inputs.runs_on or
# inputs.docker_runs_on, so private callers land on the self-hosted org
# runners (.github#70): the singleton-home-1 amd64 runners by default, and
# singleton-ci-docker (coolify-1, arm64) only for linux/arm64 image builds
# (.github#120). self-* workflows run in this public repo and stay hosted.
set -euo pipefail
cd "$(dirname "$0")/.."
SKIP_RE='^\.github/workflows/self-[a-z-]+\.yml$'
# Token-holding jobs pinned to GitHub-hosted ubuntu-latest whatever runs_on
# says (.github#129): <workflow>:<job>. Each must say exactly
# `runs-on: ubuntu-latest` and have a scripts/runner-allowlist.json entry.
HOSTED_PINNED=" pages-deploy-preview.yml:deploy pages-deploy-preview.yml:cleanup "
# The runs-on lines of a workflow's jobs, without the pinned ones.
routed_lines() {
  awk -v base="$(basename "$1")" -v pinned="$HOSTED_PINNED" '
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { job = $1; sub(/:$/, "", job) }
    /^    runs-on:/ { if (index(pinned, " " base ":" job " ") == 0) print }
  ' "$1"
}
bad=0
for pair in $HOSTED_PINNED; do
  wf="${pair%%:*}"
  job="${pair#*:}"
  line="$(awk -v job="$job" '/^  [A-Za-z0-9_-]+:[[:space:]]*$/ { cur = $1; sub(/:$/, "", cur) } cur == job && /^    runs-on:/ { print; exit }' ".github/workflows/$wf")"
  [ "$line" = '    runs-on: ubuntu-latest' ] || { echo "FAIL $wf $job must be pinned to ubuntu-latest: $line"; bad=1; }
  python3 -I -c 'import json, sys; sys.exit(0 if any(e["repo"] == "singleton-sd/.github" and e["workflow"] == sys.argv[1] and e["job"] == sys.argv[2] for e in json.load(open("scripts/runner-allowlist.json"))["jobs"]) else 1)' "$wf" "$job" \
    || { echo "FAIL $wf $job is pinned to a hosted runner without a scripts/runner-allowlist.json entry"; bad=1; }
done
checked=0
for f in .github/workflows/*.yml; do
  if [[ "$f" =~ $SKIP_RE ]]; then continue; fi
  grep -q '^  workflow_call:' "$f" || continue
  while IFS= read -r line; do
    checked=$((checked + 1))
    case "$line" in
      *"inputs.runs_on"*|*"inputs.docker_runs_on"*) ;;
      *) echo "FAIL $f: $line"; bad=1 ;;
    esac
  done < <(routed_lines "$f")
done
if [ "$checked" -lt 10 ]; then
  echo "FAIL only $checked runs-on lines found"
  exit 1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
echo "runner-routing: $checked jobs route by runs_on/docker_runs_on"

# lib-publish plan runs the tests: Redis or a docker: true caller sends it to
# the Docker runner; tag, record and publish stay on runs_on.
plan_line="$(awk '/^  plan:/{p=1} p && /^    runs-on:/{print; exit}' .github/workflows/lib-publish.yml)"
case "$plan_line" in
  *"fromJSON((inputs.redis || inputs.docker) && (inputs.docker_runs_on"*) ;;
  *) echo "FAIL lib-publish plan must route redis/docker runs to docker_runs_on: $plan_line"; exit 1 ;;
esac
echo "runner-routing: lib-publish plan routes redis/docker to docker_runs_on"

# The self-hosted Docker runners (singleton-ci-docker, singleton-home-1)
# refuse privileged containers: every setup-buildx step in
# a shared workflow must use the docker driver on self-hosted runners, or not
# run there (.github#70).
python3 -I - .github/workflows/*.yml <<'PY'
import re, sys, yaml
bad = 0
for path in sys.argv[1:]:
    if re.search(r"/self-[a-z-]+\.yml$", path):
        continue
    doc = yaml.safe_load(open(path))
    for job_name, job in (doc.get("jobs") or {}).items():
        for step in job.get("steps") or []:
            if "docker/setup-buildx-action@" not in str(step.get("uses", "")):
                continue
            cond = str(step.get("if", ""))
            driver = str((step.get("with") or {}).get("driver", ""))
            ok = (
                driver == "docker"
                or driver == "${{ runner.environment == 'self-hosted' && 'docker' || 'docker-container' }}"
                or "runner.environment != 'self-hosted'" in cond
            )
            if not ok:
                print(f"FAIL {path} {job_name}: setup-buildx step {step.get('name')!r} would start privileged BuildKit on a self-hosted runner")
                bad = 1
sys.exit(bad)
PY
echo "runner-routing: setup-buildx steps use the docker driver on self-hosted runners"

# .github#120: private callers default to the singleton-home-1 amd64 runners,
# except linux/arm64 image builds (app-image.yml, app-verify with image_smoke),
# which stay on singleton-ci-docker; db-migrate keeps its required runs_on.
HOME_LABELS="'[\"self-hosted\",\"linux\",\"amd64\",\"singleton-home-1\"]'"
CI_LABELS="'[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci\"]'"
DOCKER_LABELS="'[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci-docker\"]'"
SMOKE_DOCKER="(inputs.image_smoke && ${DOCKER_LABELS} || ${HOME_LABELS})"
bad=0
for f in .github/workflows/*.yml; do
  if [[ "$f" =~ $SKIP_RE ]]; then continue; fi
  grep -q '^  workflow_call:' "$f" || continue
  base="$(basename "$f")"
  while IFS= read -r line; do
    case "$base" in
      db-migrate.yml)
        # shellcheck disable=SC2016 # literal GitHub expression text, not a shell expansion
        [ "$line" = '    runs-on: ${{ fromJSON(inputs.runs_on) }}' ] || { echo "FAIL $f must keep its required runs_on: $line"; bad=1; } ;;
      app-image.yml)
        case "$line" in
          *singleton-home-1*|*'"amd64"'*) echo "FAIL $f builds linux/arm64 and must stay on singleton-ci-docker: $line"; bad=1 ;;
          *"$DOCKER_LABELS"*) ;;
          *) echo "FAIL $f must default to singleton-ci-docker: $line"; bad=1 ;;
        esac ;;
      *)
        case "$line" in
          *"$CI_LABELS"*) echo "FAIL $f still defaults to singleton-ci: $line"; bad=1; continue ;;
        esac
        rest="${line//"$SMOKE_DOCKER"/}"
        case "$rest" in
          *"$DOCKER_LABELS"*) echo "FAIL $f sends a non-image_smoke run to singleton-ci-docker: $line"; bad=1; continue ;;
        esac
        case "$line" in
          *"$HOME_LABELS"*) ;;
          *) echo "FAIL $f must default private callers to singleton-home-1: $line"; bad=1 ;;
        esac ;;
    esac
  done < <(routed_lines "$f")
done
if [ "$(grep -c -F "$SMOKE_DOCKER" .github/workflows/app-verify.yml)" -ne 4 ]; then
  echo "FAIL app-verify: all 4 jobs must keep image_smoke runs on singleton-ci-docker"
  bad=1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
echo "runner-routing: private defaults are singleton-home-1, arm64 image builds stay on singleton-ci-docker"
