#!/usr/bin/env bash
# Every job in a shared (caller-facing) workflow routes by inputs.runs_on or
# inputs.docker_runs_on, so private callers land on the coolify-1 runners
# (.github#70). self-* workflows run in this public repo and stay hosted.
set -euo pipefail
cd "$(dirname "$0")/.."
SKIP_RE='^\.github/workflows/self-[a-z-]+\.yml$'
bad=0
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
  done < <(grep -E '^    runs-on:' "$f")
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

# singleton-ci-docker refuses privileged containers: every setup-buildx step in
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
                print(f"FAIL {path} {job_name}: setup-buildx step {step.get('name')!r} would start privileged BuildKit on singleton-ci-docker")
                bad = 1
sys.exit(bad)
PY
echo "runner-routing: setup-buildx steps use the docker driver on self-hosted runners"
