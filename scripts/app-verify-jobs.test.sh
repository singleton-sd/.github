#!/usr/bin/env bash
# app-verify.yml has one job per service combination (verify, verify-redis,
# verify-postgres, verify-postgres-redis) because GitHub cannot skip a
# services: entry. Check that the copies stay identical apart from name, if,
# concurrency and services, that exactly one job runs for each redis/postgres
# combination, and that each job starts only the services it was asked for.
# Also that the arm64 image build has one job of its own, image-smoke, and that
# no verify job follows it to the arm64 runner (.github#511).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKFLOW="$ROOT/.github/workflows/app-verify.yml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

cat >"$TMP/check.py" <<'PY'
import copy, re, sys, yaml

doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
jobs = doc["jobs"]
want = {
    "verify": set(),
    "verify-redis": {"redis"},
    "verify-postgres": {"postgres"},
    "verify-postgres-redis": {"postgres", "redis"},
}
errors = []
if set(jobs) != set(want) | {"changes", "image-smoke"}:
    sys.exit(f"jobs are {sorted(jobs)}, expected {sorted(want) + ['changes', 'image-smoke']}")

# .github#142: the opt-in changes job, and every verify job waits for it,
# runs when it is skipped or fails (!cancelled()), and skips only on
# docs_only == 'true'.
changes = jobs["changes"]
if changes.get("if") != "${{ inputs.docs_only_skip && github.event_name == 'pull_request' }}":
    errors.append(f"changes: if is {changes.get('if')!r}")
if changes.get("continue-on-error") is not True:
    errors.append("changes: needs continue-on-error: true, so a failure there never fails the run")
if changes.get("permissions") != {"contents": "read"}:
    errors.append(f"changes: permissions are {changes.get('permissions')!r}")
DOCS = " && needs.changes.outputs.docs_only != 'true' }}"
for name in want:
    job = jobs[name]
    if job.get("needs") != "changes":
        errors.append(f"{name}: needs is {job.get('needs')!r}, expected changes")
    cond = str(job.get("if", ""))
    if not (cond.startswith("${{ !cancelled() && ") and cond.endswith(DOCS)):
        errors.append(f"{name}: if must be ${{{{ !cancelled() && <services>{DOCS}: {cond}")
    else:
        job["if"] = "${{ " + cond[len("${{ !cancelled() && "):-len(DOCS)] + " }}"

def evaluate(expr, redis, postgres):
    m = re.fullmatch(r"\$\{\{\s*(.*?)\s*\}\}", str(expr))
    if not m:
        raise ValueError(f"if is not a ${{{{ }}}} expression: {expr}")
    body = m.group(1)
    if not re.fullmatch(r"[!&| ()a-z.]+", body):
        raise ValueError(f"unexpected tokens in if: {body}")
    py = (body.replace("inputs.redis", str(redis)).replace("inputs.postgres", str(postgres))
          .replace("&&", " and ").replace("||", " or ").replace("!", " not "))
    return eval(py, {"__builtins__": {}}, {})

for redis in (False, True):
    for postgres in (False, True):
        running = [j for j in want if evaluate(jobs[j]["if"], redis, postgres)]
        expected = {s for s, on in (("redis", redis), ("postgres", postgres)) if on}
        if len(running) != 1 or want[running[0]] != expected:
            errors.append(f"redis={redis} postgres={postgres} runs {running}, expected the job with {sorted(expected) or 'no services'}")

def normal(job):
    job = copy.deepcopy(job)
    for key in ("name", "if", "needs", "concurrency", "services", "runs-on"):
        job.pop(key, None)
    # The generated nested-pin steps live only in verify (lint-contract).
    job["steps"] = [s for s in job["steps"] if not str(s.get("name", "")).startswith("Lock nested pin ")]
    return job

base = normal(jobs["verify"])
REDIS = "Provide redis-server on PATH"
service_defs = {}
for name, services in want.items():
    job = jobs[name]
    if job.get("name") != name:
        errors.append(f"{name}: name is {job.get('name')!r}")
    if not str(job.get("concurrency", {}).get("group", "")).endswith(f"-app-verify-{name}"):
        errors.append(f"{name}: concurrency group must end with -app-verify-{name}")
    if normal(job) != base:
        errors.append(f"{name}: differs from verify outside name/if/concurrency/services/runs-on")
    # .github#70, .github#120: Docker work (services:, docker) goes to
    # docker_runs_on, whose private default is the singleton-home-1 amd64
    # runners; everything else follows runs_on (singleton-home-1). image_smoke
    # has no say here: only the image-smoke job below uses singleton-ci-docker
    # (.github#511). Public repos get ubuntu-latest.
    runs_on = str(job.get("runs-on", ""))
    home = '\'["self-hosted","linux","amd64","singleton-home-1"]\''
    docker = (
        "inputs.docker_runs_on != '' && inputs.docker_runs_on" in runs_on
        and f"== 'true' && {home} || " in runs_on
    )
    plain = (
        "inputs.runs_on != '' && inputs.runs_on" in runs_on
        and f"== 'true' && {home} || " in runs_on
    )
    private_check = "github.event.repository.private) == 'true'" in runs_on
    if '"singleton-ci"' in runs_on:
        errors.append(f"{name}: runs-on still defaults to singleton-ci, got {runs_on!r}")
    if "image_smoke" in runs_on or "arm64" in runs_on:
        errors.append(f"{name}: image_smoke must not move it to the arm64 runner (.github#511), got {runs_on!r}")
    if any("docker/" in str(s.get("uses", "")) or "docker buildx" in str(s.get("run", "")) for s in job["steps"]):
        errors.append(f"{name}: builds an image; that belongs in image-smoke (.github#511)")
    if services and not (runs_on.startswith("${{ fromJSON((inputs.docker_runs_on") and docker and private_check and "inputs.runs_on" not in runs_on):
        errors.append(f"{name}: has services, so runs-on must follow docker_runs_on (singleton-home-1), got {runs_on!r}")
    if not services and not (runs_on.startswith("${{ fromJSON((inputs.docker || inputs.redis_server) && (inputs.docker_runs_on") and docker and plain and private_check):
        errors.append(f"{name}: runs-on must send docker or redis_server runs to docker_runs_on and otherwise follow runs_on / singleton-home-1, got {runs_on!r}")
    # docs/app.md: redis-server is there before any caller code runs, and only
    # callers that ask for it pull the image (.github#493).
    names = [s.get("name") for s in job["steps"]]
    redis = names.index(REDIS) if names.count(REDIS) == 1 else len(names)
    if redis == len(names) or job["steps"][redis].get("if") != "${{ inputs.redis_server }}":
        errors.append(f"{name}: needs one step {REDIS!r} with if: inputs.redis_server")
    if any(s not in names or names.index(s) < redis for s in ("Set up pnpm and Node", "Install dependencies")):
        errors.append(f"{name}: {REDIS!r} must come before the pnpm and Node setup and the install")
    got = set((job.get("services") or {}).keys())
    if got != services:
        errors.append(f"{name}: services are {sorted(got)}, expected {sorted(services)}")
    for svc, spec in (job.get("services") or {}).items():
        if not re.fullmatch(rf"{svc}@sha256:[0-9a-f]{{64}}", str(spec.get("image", ""))):
            errors.append(f"{name}: service {svc} image is not pinned by digest")
        if "health-cmd" not in str(spec.get("options", "")):
            errors.append(f"{name}: service {svc} has no health check")
        if service_defs.setdefault(svc, spec) != spec:
            errors.append(f"{name}: service {svc} differs from its definition in another job")

# .github#511: the image build runs beside the verify job, in one job whose
# failure fails the run, which installs nothing and gives a fork's pull request
# no token.
smoke = jobs["image-smoke"]
FORK = "(github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository) && "
SMOKE_JOB = {
    "name": "image-smoke",
    "needs": "changes",
    "if": "${{ !cancelled() && inputs.image_smoke && needs.changes.outputs.docs_only != 'true' }}",
    "runs-on": "${{ fromJSON((inputs.docker_runs_on != '' && inputs.docker_runs_on || (format('{0}', github.event.repository.private) == 'true' && '[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci-docker\"]' || '[\"ubuntu-latest\"]'))) }}",
    "permissions": {"contents": "read", "packages": "read"},
}
for key, value in SMOKE_JOB.items():
    if smoke.get(key) != value:
        errors.append(f"image-smoke: {key} is {smoke.get(key)!r}, expected {value!r}")
# With the services, as the verify jobs' own names have: two calls for one
# folder with different services must not cancel each other.
GROUP = jobs["verify"]["concurrency"]["group"].replace("-app-verify-verify", "-app-verify-image-smoke-${{ inputs.redis }}-${{ inputs.postgres }}")
if smoke.get("concurrency", {}).get("group") != GROUP or "${{ inputs.concurrency_group }}" not in GROUP:
    errors.append(f"image-smoke: concurrency group must be {GROUP}")
if "continue-on-error" in smoke or any("continue-on-error" in s for s in smoke["steps"]):
    errors.append("image-smoke: a failure must fail the run, so no continue-on-error")
if any("pnpm" in str(s.get("run", "")) or str(s.get("uses", "")).startswith("./") for s in smoke["steps"]):
    errors.append("image-smoke: must not install or run the caller's scripts")
names = [s.get("name") for s in smoke["steps"]]
ORDER = ["Check out repository", "Check out shared actions", "Check out the pull request merge result",
         "Validate script names and paths", "Remove shared actions checkout", "Set up Docker Buildx",
         "Arm64 image smoke (no publish)", "Image must refuse to start without configuration"]
if [n for n in names if n in ORDER] != ORDER:
    errors.append(f"image-smoke: steps are {names}, expected in this order {ORDER}")
else:
    # The copies of the first four steps must not drift from the verify job's.
    for n in ORDER[:4]:
        if smoke["steps"][names.index(n)] != next(s for s in jobs["verify"]["steps"] if s.get("name") == n):
            errors.append(f"image-smoke: step {n!r} differs from the verify job's")
    if smoke["steps"][names.index(ORDER[4])].get("run") != 'rm -rf "${GITHUB_WORKSPACE}/.github-workflows-src"':
        errors.append("image-smoke: must remove the helper checkout from the build context")
    build = smoke["steps"][names.index(ORDER[6])]
    if "if" in build:
        errors.append(f"image-smoke: the build must always run, if is {build['if']!r}")
    if "docker buildx build --platform linux/arm64 --load" not in build["run"] or not re.search(r'if \[ "\$arch" != arm64 \]; then\n  echo "::error::[^\n]*\n  exit 1\nfi\n', build["run"]):
        errors.append("image-smoke: must build linux/arm64 and check the image's architecture")
    if build["env"].get("NODE_AUTH_TOKEN") != "${{ " + FORK + "(secrets.node_auth_token || github.token) || '' }}":
        errors.append("image-smoke: the build token must be empty on a fork's pull request (#61)")
if sum("NODE_AUTH_TOKEN" in (s.get("env") or {}) for s in smoke["steps"]) != 1:
    errors.append("image-smoke: only the build step may get NODE_AUTH_TOKEN")

if errors:
    sys.exit("\n".join(errors))
print("OK app-verify jobs")
PY

python3 -I "$TMP/check.py" "$WORKFLOW" || fail "app-verify jobs drifted (see above)"

# The check must catch drift: change one step in one copy.
python3 -I - "$WORKFLOW" "$TMP/drift.yml" <<'PY'
import sys
s = open(sys.argv[1], encoding="utf-8").read()
marker = "  verify-postgres:\n"
head, tail = s.split(marker, 1)
tail = tail.replace("pnpm install --frozen-lockfile", "pnpm install", 1)
open(sys.argv[2], "w", encoding="utf-8").write(head + marker + tail)
PY
if python3 -I "$TMP/check.py" "$TMP/drift.yml" >/dev/null 2>&1; then
  fail "a drifted verify-postgres step was not detected"
fi

# And a service started where it was not asked for.
python3 -I - "$WORKFLOW" "$TMP/extra.yml" <<'PY'
import sys
s = open(sys.argv[1], encoding="utf-8").read()
old = "if: ${{ !cancelled() && inputs.postgres && !inputs.redis && needs.changes.outputs.docs_only != 'true' }}"
assert old in s, "fixture marker"
s = s.replace(old, "if: ${{ !cancelled() && inputs.postgres && needs.changes.outputs.docs_only != 'true' }}", 1)
open(sys.argv[2], "w", encoding="utf-8").write(s)
PY
if python3 -I "$TMP/check.py" "$TMP/extra.yml" >/dev/null 2>&1; then
  fail "overlapping job conditions were not detected"
fi

# And a verify job that would skip without the docs-only result (.github#142).
python3 -I - "$WORKFLOW" "$TMP/nodocs.yml" <<'PY'
import sys
s = open(sys.argv[1], encoding="utf-8").read()
old = "if: ${{ !cancelled() && inputs.redis && !inputs.postgres && needs.changes.outputs.docs_only != 'true' }}"
assert old in s, "fixture marker"
s = s.replace(old, "if: ${{ inputs.redis && !inputs.postgres && needs.changes.outputs.docs_only != 'true' }}", 1)
open(sys.argv[2], "w", encoding="utf-8").write(s)
PY
if python3 -I "$TMP/check.py" "$TMP/nodocs.yml" >/dev/null 2>&1; then
  fail "a verify job without !cancelled() was not detected"
fi

# And redis-server after the install, or without its condition, in all jobs (.github#493).
for change in moved unconditional; do
  python3 -I - "$WORKFLOW" "$TMP/redis.yml" "$change" <<'PY'
import re, sys
s = open(sys.argv[1], encoding="utf-8").read()
step = re.compile(r"      - name: Provide redis-server on PATH\n(?:        .*\n|\n)+")
condition = "        if: ${{ inputs.redis_server }}\n"
found = set(step.findall(s))
assert len(step.findall(s)) == 4 and len(found) == 1 and condition in min(found), "fixture marker"
old = found.pop()
if sys.argv[3] == "moved":
    after = "      - name: Typecheck\n"
    assert s.count(after) == 4, "fixture marker"
    s = s.replace(old, "").replace(after, old + after)
else:
    s = s.replace(old, old.replace(condition, ""))
open(sys.argv[2], "w", encoding="utf-8").write(s)
PY
  if out="$(python3 -I "$TMP/check.py" "$TMP/redis.yml" 2>&1)"; then fail "redis-server ${change} was not detected"; fi
  [ "$(grep -c "Provide redis-server on PATH" <<<"$out")" -eq 4 ] || fail "redis-server ${change}: expected 4 findings: ${out}"
done

# And each way to undo the image-smoke split (.github#511).
smoke_case() { # <what>, <old text>, <new text>, <expected finding>; edits its last occurrence
  python3 -I - "$WORKFLOW" "$TMP/smoke.yml" "$2" "$3" <<'PY'
import sys
s = open(sys.argv[1], encoding="utf-8").read()
head, found, tail = s.rpartition(sys.argv[3])
assert found, "fixture marker"
open(sys.argv[2], "w", encoding="utf-8").write(head + sys.argv[4] + tail)
PY
  local out
  if out="$(python3 -I "$TMP/check.py" "$TMP/smoke.yml" 2>&1)"; then fail "$1 was not detected"; fi
  grep -qF -- "$4" <<<"$out" || fail "$1: no '$4' in: $out"
}
HOME_LABELS='["self-hosted","linux","amd64","singleton-home-1"]'
ARM_LABELS='["self-hosted","linux","arm64","singleton-ci-docker"]'
FORK_GUARD='(github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository) && '
smoke_case "a verify job on the arm64 runner" "$HOME_LABELS" "$ARM_LABELS" "verify-postgres-redis: image_smoke must not move it"
smoke_case "the image build on an amd64 runner" "$ARM_LABELS" "$HOME_LABELS" "image-smoke: runs-on is"
smoke_case "an image-smoke job that can't fail the run" "    name: image-smoke" $'    name: image-smoke\n    continue-on-error: true' "a failure must fail the run"
smoke_case "a token on a fork's pull request" "${FORK_GUARD}(secrets.node_auth_token" "(secrets.node_auth_token" "must be empty on a fork"
smoke_case "a build for another platform" "docker buildx build --platform linux/arm64 --load" "docker buildx build --load" "must build linux/arm64"
# shellcheck disable=SC2016 # literal text of the workflow
smoke_case "no architecture check" 'if [ "$arch" != arm64 ]; then' "if false; then" "must build linux/arm64"
smoke_case "an architecture check that can't fail" $'expected arm64"\n            exit 1' $'expected arm64"\n            true' "must build linux/arm64"
# shellcheck disable=SC2016 # literal text of the workflow
smoke_case "a group without concurrency_group" '-${{ inputs.concurrency_group }}-app-verify-image-smoke' '-app-verify-image-smoke' "concurrency group must be"
smoke_case "an image build that waits for verify" "    needs: changes" "    needs: [changes, verify]" "image-smoke: needs is"
# shellcheck disable=SC2016 # literal text of the workflow
smoke_case "a drifted guard step" 'IMAGE_SMOKE: ${{ inputs.image_smoke }}' "IMAGE_SMOKE: true" "differs from the verify job's"
# shellcheck disable=SC2016 # literal text of the workflow
smoke_case "the helper checkout in the build context" 'run: rm -rf "${GITHUB_WORKSPACE}/.github-workflows-src"' "run: 'true'" "must remove the helper checkout"

echo "OK app-verify-jobs"
