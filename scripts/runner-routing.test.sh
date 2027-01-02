#!/usr/bin/env bash
# Every job in a shared (caller-facing) workflow routes by inputs.runs_on or
# inputs.docker_runs_on, so private callers land on the self-hosted org
# runners (.github#70): the singleton-home-1 amd64 runners by default,
# singleton-token for jobs that hold a token (.github#441, .github#484), and
# singleton-ci-docker (coolify-1, arm64) only for linux/arm64 image builds
# (.github#120). self-* workflows run in this public repo and stay hosted.
# Two exceptions, below: assets-publish.yml's npm job, and pages-deploy-app.yml.
set -euo pipefail
cd "$(dirname "$0")/.."
SKIP_RE='^\.github/workflows/self-[a-z-]+\.yml$'
bad=0
checked=0
# First exception: assets-publish.yml's npm job runs only for public repos
# and always on ubuntu-latest, because npm Trusted Publishing supports only
# cloud-hosted runners (.github#270). It stays exempt only while its if:
# keeps the public-only gate, so a private caller can never land there.
PUBLIC_GATE="format('{0}', github.event.repository.private) == 'false'"
hosted_ok() { # <file> <job>
  [ "$1" = .github/workflows/assets-publish.yml ] && [ "$2" = npm ] || return 1
  awk -v job="$2" '$0 == "  " job ":" {p=1; next} p && /^  [a-z]/ {exit} p && /^    if:/ {print; exit}' "$1" |
    grep -qF -- "&& ${PUBLIC_GATE} }}"
}
# Second exception: pages-deploy-app.yml reads a token that can edit every
# Pages project, so its caller must not choose the runner (.github#463). Its
# jobs have exactly this line, the deploy job with the token runners in it.
# shellcheck disable=SC2016 # literal GitHub expression text, not a shell expansion
FIXED_RUNNER='    runs-on: ${{ fromJSON(format('"'{0}'"', github.event.repository.private) == '"'true'"' && '"'"'["self-hosted","linux","amd64","singleton-home-1"]'"'"' || '"'"'["ubuntu-latest"]'"'"') }}'
FIXED_TOKEN_RUNNER="${FIXED_RUNNER/'["self-hosted","linux","amd64","singleton-home-1"]'/'["singleton-token"]'}"
for f in .github/workflows/*.yml; do
  if [[ "$f" =~ $SKIP_RE ]]; then continue; fi
  grep -q '^  workflow_call:' "$f" || continue
  while IFS=$'\t' read -r job line; do
    checked=$((checked + 1))
    if [ "$f" = .github/workflows/pages-deploy-app.yml ]; then
      want="$FIXED_RUNNER"
      if [ "$job" = deploy ]; then want="$FIXED_TOKEN_RUNNER"; fi
      if [ "$line" = "$want" ]; then echo "OK $f / $job: the caller cannot choose the runner (.github#463)"
      else echo "FAIL $f / $job must use the fixed runner (.github#463): $line"; bad=1; fi
      continue
    fi
    case "$line" in
      *"inputs.runs_on"*|*"inputs.docker_runs_on"*) ;;
      "    runs-on: ubuntu-latest")
        if hosted_ok "$f" "$job"; then echo "OK $f / $job: public-only, GitHub-hosted (.github#270)"
        else echo "FAIL $f / $job: $line"; bad=1; fi ;;
      *) echo "FAIL $f / $job: $line"; bad=1 ;;
    esac
  done < <(awk '/^  [a-z][a-z0-9_-]*:$/ {job=substr($1, 1, length($1) - 1)} /^    runs-on:/ {print job "\t" $0}' "$f")
done
if [ "$checked" -lt 10 ]; then
  echo "FAIL only $checked runs-on lines found"
  exit 1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
echo "runner-routing: $checked jobs route by runs_on/docker_runs_on, or are an exception above"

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
# except linux/arm64 image builds (app-image.yml, app-image-test.yml,
# app-verify's image-smoke job),
# which stay on singleton-ci-docker; db-migrate keeps its required runs_on.
HOME_LABELS="'[\"self-hosted\",\"linux\",\"amd64\",\"singleton-home-1\"]'"
CI_LABELS="'[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci\"]'"
DOCKER_LABELS="'[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci-docker\"]'"
# .github#441, .github#484: jobs that hold a token run on the pool without
# Docker. Exactly these; the check at the end finds a token job in no list.
TOKEN_LABELS="'[\"singleton-token\"]'"
TOKEN_JOBS=" release-version.yml:push lib-publish.yml:tag lib-publish.yml:record lib-publish.yml:publish assets-publish.yml:pages assets-publish-github-packages.yml:github-packages autofix.yml:push config-read.yml:read pages-build-app.yml:config pages-build-app-config.yml:config pages-visual-images.yml:post pages-visual-images.yml:cleanup pages-deploy-app.yml:deploy pages-deploy-production.yml:deploy db-template-sync.yml:sync app-template-update.yml:update "
TOKEN_EXPR="inputs.runs_on != '' && inputs.runs_on || (format('{0}', github.event.repository.private) == 'true' && ${TOKEN_LABELS} || '[\"ubuntu-latest\"]')"
# A caller on a schedule has no repository in its event, so it names the sync
# job's runner itself.
SYNC_EXPR="inputs.sync_runs_on != '' && inputs.sync_runs_on || ${TOKEN_EXPR}"
token_jobs=0
bad=0
smoke_jobs=0
# The token runners have no Docker, so no container and no services. Only these
# two job keys are checked, not what a step runs.
for token_job in $TOKEN_JOBS; do
  if awk -v job="${token_job#*:}" '/^  [^ #]/ { on = ($0 ~ "^  " job ":") } on && /^    (container|services):/ { found = 1 } END { exit !found }' ".github/workflows/${token_job%%:*}"; then
    echo "FAIL $token_job uses a container or services, which need Docker"; bad=1
  fi
done
for f in .github/workflows/*.yml; do
  if [[ "$f" =~ $SKIP_RE ]]; then continue; fi
  grep -q '^  workflow_call:' "$f" || continue
  base="$(basename "$f")"
  while IFS=$'\t' read -r job line; do
    # Never reached by a private caller (see hosted_ok above, .github#270).
    if [ "$line" = "    runs-on: ubuntu-latest" ] && hosted_ok "$f" "$job"; then continue; fi
    if [[ "$TOKEN_JOBS" == *" $base:$job "* ]]; then
      token_jobs=$((token_jobs + 1))
      want="$TOKEN_EXPR"
      case "$base" in db-template-sync.yml|app-template-update.yml) want="$SYNC_EXPR" ;; esac
      case "$line" in
        *singleton-home-1*|*singleton-ci*|*docker_runs_on*) echo "FAIL $f $job must not fall back to a pool with Docker: $line"; bad=1 ;;
        # The whole line: nothing in front of it can pick another runner.
        "    runs-on: \${{ fromJSON(${want}) }}"|"    runs-on: \${{ fromJSON((${want})) }}") ;;
        "$FIXED_TOKEN_RUNNER") [ "$base" = pages-deploy-app.yml ] || { echo "FAIL $f $job must let runs_on choose: $line"; bad=1; } ;;
        *) echo "FAIL $f $job must default private callers to singleton-token: $line"; bad=1 ;;
      esac
      continue
    fi
    case "$line" in
      *singleton-token*) echo "FAIL $f $job is not in TOKEN_JOBS: $line"; bad=1; continue ;;
    esac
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
      app-image-test.yml)
        case "$line" in
          *singleton-home-1*|*'"amd64"'*) echo "FAIL $f tests images and must stay on singleton-ci-docker: $line"; bad=1 ;;
          *"$DOCKER_LABELS"*) ;;
          *) echo "FAIL $f must default to singleton-ci-docker: $line"; bad=1 ;;
        esac ;;
      *)
        case "$line" in
          *"$CI_LABELS"*) echo "FAIL $f still defaults to singleton-ci: $line"; bad=1; continue ;;
        esac
        # app-verify's arm64 image build has a job of its own (.github#511).
        if [ "$base/$job" = app-verify.yml/image-smoke ]; then
          case "$line" in
            *singleton-home-1*) echo "FAIL $f / $job builds linux/arm64 and must stay on singleton-ci-docker: $line"; bad=1 ;;
            *"$DOCKER_LABELS"*) smoke_jobs=$((smoke_jobs + 1)) ;;
            *) echo "FAIL $f / $job must default to singleton-ci-docker: $line"; bad=1 ;;
          esac
          continue
        fi
        case "$line" in
          *"$DOCKER_LABELS"*) echo "FAIL $f / $job builds no arm64 image, so it must not use singleton-ci-docker: $line"; bad=1; continue ;;
        esac
        case "$line" in
          *"$HOME_LABELS"*) ;;
          *) echo "FAIL $f must default private callers to singleton-home-1: $line"; bad=1 ;;
        esac ;;
    esac
  done < <(awk '/^  [a-z][a-z0-9_-]*:$/ {job=substr($1, 1, length($1) - 1)} /^    runs-on:/ {print job "\t" $0}' "$f")
done
if [ "$smoke_jobs" -ne 1 ]; then
  echo "FAIL app-verify: no image-smoke job on singleton-ci-docker"
  bad=1
fi
if [ "$token_jobs" -ne "$(wc -w <<<"$TOKEN_JOBS")" ]; then
  echo "FAIL found $token_jobs of the jobs in TOKEN_JOBS"
  bad=1
fi
if [ "$bad" -ne 0 ]; then exit 1; fi
# .github#484: a job with a write permission, or that mints a GitHub App token,
# is in TOKEN_JOBS or here with the reason it stays.
TOKEN_STAY=" app-image.yml:push assets-publish.yml:npm pages-deploy.yml:deploy pages-visual.yml:comment pages-visual.yml:cleanup "
# app-image push: builds with Docker on arm64.
# assets-publish npm: npm Trusted Publishing needs a GitHub-hosted runner.
# pages-deploy: deprecated (.github#360).
# pages-visual: only pull-requests: write. The pool is for id-token, App,
# packages and contents tokens (handbook rules/ci.md).
# Not seen: a token that reaches a job only as a secret, and jobs that call
# another workflow.
python3 -I - "$TOKEN_JOBS" "$TOKEN_STAY" .github/workflows/*.yml <<'PY'
import re, sys, yaml
moved, stay = (set(a.split()) for a in sys.argv[1:3])
errors = [f"{job} is in both lists" for job in sorted(moved & stay)]
found = set()
for path in sys.argv[3:]:
    base = path.rsplit("/", 1)[-1]
    doc = yaml.safe_load(open(path))
    # YAML 1.1 reads the key `on` as true.
    if base.startswith("self-") or "workflow_call" not in (doc.get("on") or doc.get(True) or {}):
        continue
    for name, job in doc["jobs"].items():
        if "steps" not in job:
            continue
        # No permissions block at all means whatever the caller grants.
        perms = job.get("permissions", doc.get("permissions", "write-all"))
        writes = "write" in perms.values() if isinstance(perms, dict) else perms != "read-all"
        # A step that only locks an action's pin never runs.
        live = [s for s in job["steps"] if str(s.get("if", "")) != "${{ github.run_attempt == 0 }}"]
        mints = any(re.search(r"app-token(@|$)", str(s.get("uses", ""))) for s in live)
        if writes or mints:
            found.add(f"{base}:{name}")
errors += [f"{job} holds a token: add it to TOKEN_JOBS, or to TOKEN_STAY with a reason" for job in sorted(found - moved - stay)]
errors += [f"{job} is listed but holds no token" for job in sorted((moved | stay) - found)]
sys.exit("\n".join(f"FAIL {e}" for e in errors) if errors else 0)
PY
# The scan's actionlint accepts the org CI runner labels, not
# singleton-release or a near miss.
python3 -I - .github/workflows/security-scan.yml <<'PY'
import re, sys
text = open(sys.argv[1]).read()
flags = len(re.findall(r"(?<!\S)-ignore\s", text))
found = re.findall(r"-ignore '([^']+)'", text)
if len(found) != 1 or flags != 1:
    sys.exit(f"FAIL security-scan: expected one actionlint -ignore, found {flags}")
accepts = lambda label: bool(re.search(found[0], f'label "{label}" is unknown. available labels are "x"'))
bad = [l for l in ("singleton-ci", "singleton-ci-docker", "singleton-home-1", "singleton-token", "amd64") if not accepts(l)]
bad += [l for l in ("singleton-release", "singleton-tokens", "my-singleton-token", "singleton") if accepts(l)]
bad += [m for m in ('label "singleton-token" conflicts with label "amd64"', 'the label "amd64" is unknown.') if re.search(found[0], m)]
sys.exit(f"FAIL security-scan: wrong answer for the runner labels {bad}" if bad else 0)
PY
echo "runner-routing: the security scan accepts the caller runner labels, not singleton-release"

echo "runner-routing: private defaults are singleton-home-1, token jobs singleton-token, arm64 image builds stay on singleton-ci-docker"
