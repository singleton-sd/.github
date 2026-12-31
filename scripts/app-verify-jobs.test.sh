#!/usr/bin/env bash
# app-verify.yml has one job per service combination (verify, verify-redis,
# verify-postgres, verify-postgres-redis) because GitHub cannot skip a
# services: entry. Check that the copies stay identical apart from name, if,
# concurrency and services, that exactly one job runs for each redis/postgres
# combination, and that each job starts only the services it was asked for.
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
if set(jobs) != set(want) | {"changes"}:
    sys.exit(f"jobs are {sorted(jobs)}, expected {sorted(want) + ['changes']}")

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
    # runners, except image_smoke (a linux/arm64 build), which stays on
    # singleton-ci-docker; everything else follows runs_on (singleton-home-1).
    # Public repos get ubuntu-latest.
    runs_on = str(job.get("runs-on", ""))
    home = '\'["self-hosted","linux","amd64","singleton-home-1"]\''
    smoke = '\'["self-hosted","linux","arm64","singleton-ci-docker"]\''
    docker = (
        "inputs.docker_runs_on != '' && inputs.docker_runs_on" in runs_on
        and f"(inputs.image_smoke && {smoke} || {home})" in runs_on
    )
    plain = (
        "inputs.runs_on != '' && inputs.runs_on" in runs_on
        and f"== 'true' && {home} || " in runs_on
    )
    private_check = "github.event.repository.private) == 'true'" in runs_on
    if '"singleton-ci"' in runs_on:
        errors.append(f"{name}: runs-on still defaults to singleton-ci, got {runs_on!r}")
    if services and not (runs_on.startswith("${{ fromJSON((inputs.docker_runs_on") and docker and private_check and "inputs.runs_on" not in runs_on):
        errors.append(f"{name}: has services, so runs-on must follow docker_runs_on (singleton-home-1, singleton-ci-docker with image_smoke), got {runs_on!r}")
    if not services and not (runs_on.startswith("${{ fromJSON((inputs.image_smoke || inputs.docker || inputs.redis_server) && (inputs.docker_runs_on") and docker and plain and private_check):
        errors.append(f"{name}: runs-on must send image_smoke, docker or redis_server runs to docker_runs_on and otherwise follow runs_on / singleton-home-1, got {runs_on!r}")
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

echo "OK app-verify-jobs"
