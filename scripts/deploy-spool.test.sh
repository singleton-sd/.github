#!/usr/bin/env bash
# Tests for scripts/deploy-spool.py with a fake root hook (IMG-02 AC1-AC3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLIENT="$ROOT/scripts/deploy-spool.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
DIGEST="sha256:$(printf 'a%.0s' $(seq 64))"
SHA="0123456789abcdef0123456789abcdef01234567"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

base=(GITHUB_JOB=job GITHUB_OUTPUT="$TMP/gh-output" GITHUB_STEP_SUMMARY="$TMP/gh-summary"
  GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=singleton-sd/tenancy-app GITHUB_SHA="$SHA"
  GITHUB_RUN_ID=42 GITHUB_RUN_ATTEMPT=1 APP=tenancy-app DIGEST="$DIGEST" "SERVICES=api,ops"
  RUNNER_TEMP="$TMP" TIMEOUT_SECONDS=10 POLL_SECONDS=1)

expect_fail() {
  local needle="$1"
  shift
  local out code
  set +e
  out="$(env "${base[@]}" "$@" python3 -I "$CLIENT" 2>&1)"
  code=$?
  set -e
  [ "$code" -ne 0 ] || fail "expected failure ($needle): $out"
  case "$out" in
    *"$needle"*) echo "OK refused: $needle" ;;
    *) fail "expected '$needle' in: $out" ;;
  esac
}

# AC1: dry_run writes the request it would send, with exactly those services.
out="$(env "${base[@]}" GITHUB_REF=refs/pull/3/merge DRY_RUN=true python3 -I "$CLIENT")"
python3 -I - "$TMP/deploy-spool-request.json" "$DIGEST" <<'PY' || fail "dry_run request"
import json, re, sys
r = json.load(open(sys.argv[1]))
assert r["schema"] == 2 and r["kind"] == "deploy", r
assert r["services"] == ["api", "ops"], r
assert r["digest"] == sys.argv[2] and re.fullmatch(r"42-1-deploy-job-[0-9a-f]{8}", r["request_id"]), r
PY
echo "OK dry_run request names api,ops and the digest"
[ ! -e "$TMP/spool" ] || fail "dry_run touched a spool"

# AC2: empty list or a bad name fails before anything is written.
mkdir -p "$TMP/spool/status"
expect_fail "services is empty" SPOOL_DIR="$TMP/spool" SERVICES=""
expect_fail "invalid service name 'API'" SPOOL_DIR="$TMP/spool" SERVICES="api,API"
expect_fail "invalid service name 'a b'" SPOOL_DIR="$TMP/spool" SERVICES="a b"
expect_fail "ref is refs/pull/3/merge" SPOOL_DIR="$TMP/spool" GITHUB_REF=refs/pull/3/merge
expect_fail "digest must be sha256" SPOOL_DIR="$TMP/spool" DIGEST=latest
expect_fail "kind must be deploy or db-migrate" SPOOL_DIR="$TMP/spool" KIND=restart
expect_fail "db-migrate takes no services" SPOOL_DIR="$TMP/spool" KIND=db-migrate
expect_fail "dry_run must be true or false" SPOOL_DIR="$TMP/spool" DRY_RUN=True
for entry in "$TMP/spool"/* "$TMP/spool"/.[!.]*; do
  [ -e "$entry" ] || continue
  [ "$(basename "$entry")" = status ] || fail "a refused request wrote into the spool: $entry"
done

# fake_hook STATUS_JSON: waits for request.json, checks it, writes the status.
fake_hook() {
  python3 -I - "$TMP/spool" "$1" <<'PY' &
import json, os, sys, time
spool, status = sys.argv[1], sys.argv[2]
for _ in range(100):
    path = os.path.join(spool, "request.json")
    if os.path.exists(path):
        req = json.load(open(path))
        os.remove(path)
        data = json.loads(status)
        data.setdefault("request_id", req["request_id"])
        time.sleep(0.5)
        with open(os.path.join(spool, "status", req["request_id"] + ".json"), "w") as h:
            json.dump(data, h)
        sys.exit(0)
    time.sleep(0.1)
sys.exit(1)
PY
}

fake_hook '{"state": "deployed", "services": {"api": {"ready": true}, "ops": {"ready": true}}}'
env "${base[@]}" SPOOL_DIR="$TMP/spool" python3 -I "$CLIENT" >/dev/null || fail "deployed should pass"
wait
echo "OK deployed"

# AC3: one service fails /ready; the step fails and names it.
fake_hook '{"status": "rolled_back", "services": {"api": {"ready": true}, "ops": {"ready": false, "detail": "/ready 503"}}}'
expect_fail "failed services: ops (/ready 503)" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=2
wait

fake_hook '{"state": "refused", "changed": false}'
expect_fail "ended in state 'refused'" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=3
wait

fake_hook '{"state": "migrated"}'
env "${base[@]}" SPOOL_DIR="$TMP/spool" KIND=db-migrate SERVICES= GITHUB_RUN_ATTEMPT=4 python3 -I "$CLIENT" >/dev/null || fail "migrated should pass"
wait
echo "OK db-migrate migrated"

fake_hook '{"state": "deployed"}'
expect_fail "ended in state 'deployed'" SPOOL_DIR="$TMP/spool" KIND=db-migrate SERVICES= GITHUB_RUN_ATTEMPT=5
wait

# An unknown in-progress state keeps waiting until the final state.
python3 -I - "$TMP/spool" <<'PY' &
import json, os, sys, time
spool = sys.argv[1]
while not os.path.exists(os.path.join(spool, "request.json")):
    time.sleep(0.1)
req = json.load(open(os.path.join(spool, "request.json")))
os.remove(os.path.join(spool, "request.json"))
path = os.path.join(spool, "status", req["request_id"] + ".json")
json.dump({"request_id": req["request_id"], "state": "pulling"}, open(path, "w"))
time.sleep(2)
json.dump({"request_id": req["request_id"], "state": "deployed"}, open(path, "w"))
PY
env "${base[@]}" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=8 python3 -I "$CLIENT" >/dev/null || fail "pulling then deployed should pass"
wait
echo "OK unknown state 'pulling' waited for deployed"

# A state with a newline cannot inject outputs or workflow commands.
: > "$TMP/out"
fake_hook '{"state": "failed\nrequest_file=/etc/passwd", "services": {"api": {"ready": false, "detail": "x\n::warning::injected"}}}'
expect_fail "ended in state 'invalid'" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=9 GITHUB_OUTPUT="$TMP/out"
wait
grep -qx 'state=invalid' "$TMP/out" || fail "state output not sanitized"
if grep -q 'request_file' "$TMP/out"; then fail "a status value injected an output"; fi

# Timeout withdraws the unpicked request, so the next deploy is not blocked.
expect_fail "ended in state 'timeout'" SPOOL_DIR="$TMP/spool" TIMEOUT_SECONDS=2 GITHUB_RUN_ATTEMPT=6
[ ! -e "$TMP/spool/request.json" ] || fail "timeout left request.json behind"

# Cancel (SIGTERM) withdraws it too.
env "${base[@]}" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=10 TIMEOUT_SECONDS=30 python3 -I "$CLIENT" >/dev/null 2>&1 &
pid=$!
for _ in $(seq 50); do [ -e "$TMP/spool/request.json" ] && break; sleep 0.1; done
[ -e "$TMP/spool/request.json" ] || fail "request.json never appeared"
kill -TERM "$pid"
set +e
wait "$pid"
code=$?
set -e
[ "$code" -ne 0 ] || fail "cancelled run passed"
[ ! -e "$TMP/spool/request.json" ] || fail "cancel left request.json behind"
echo "OK timeout and cancel withdraw the request"

# Two legs of one matrix job (same run, attempt and job) get different ids.
mkdir -p "$TMP/leg1"
env "${base[@]}" GITHUB_REF=refs/pull/3/merge DRY_RUN=true RUNNER_TEMP="$TMP/leg1" python3 -I "$CLIENT" >/dev/null
mkdir -p "$TMP/leg2"
env "${base[@]}" GITHUB_REF=refs/pull/3/merge DRY_RUN=true RUNNER_TEMP="$TMP/leg2" python3 -I "$CLIENT" >/dev/null
python3 -I - "$TMP/leg1/deploy-spool-request.json" "$TMP/leg2/deploy-spool-request.json" <<'PY' || fail "matrix legs share a request_id"
import json, sys
a, b = (json.load(open(p))["request_id"] for p in sys.argv[1:])
assert a != b, (a, b)
PY
echo "OK matrix legs get distinct request ids"

# A per-service state of an unexpected type does not crash a good deploy.
fake_hook '{"state": "deployed", "services": {"api": {"state": ["ok"]}, "ops": {"status": {"x": 1}}}}'
out="$(env "${base[@]}" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=11 python3 -I "$CLIENT" 2>&1)" || fail "odd service state failed the deploy: $out"
wait
echo "OK odd per-service state shapes are tolerated"

# Withdraw takes back only this run's own unclaimed request.
python3 -I -B - "$TMP/spool" "$CLIENT" <<'PY' || fail "withdraw touched a request that is not ours"
import importlib.util, json, os, sys
spool, client = sys.argv[1:]
spec = importlib.util.spec_from_file_location("c", client); c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
final = os.path.join(spool, "request.json")
# Claimed by the hook (renamed away): left alone.
c.write_request(spool, {"request_id": "mine"})
claimed = os.path.join(spool, "claimed.json"); os.rename(final, claimed)
c.withdraw_request(spool, "mine")
assert os.path.exists(claimed); os.unlink(claimed); os.unlink(c.own_path(spool, "mine"))
# Claimed, then another run wrote request.json: never moved.
c.write_request(spool, {"request_id": "mine"})
os.rename(final, claimed)
json.dump({"request_id": "other"}, open(final, "w"))
ino = os.stat(final).st_ino
c.withdraw_request(spool, "mine")
assert os.stat(final).st_ino == ino and json.load(open(final))["request_id"] == "other"
os.unlink(final); os.unlink(claimed); os.unlink(c.own_path(spool, "mine"))
# Unclaimed own request: withdrawn.
c.write_request(spool, {"request_id": "mine"})
c.withdraw_request(spool, "mine")
assert not os.path.exists(final)
os.unlink(c.own_path(spool, "mine"))
assert not [n for n in os.listdir(spool) if n.startswith(".")], os.listdir(spool)
PY
# shellcheck disable=SC2016 # literal ${REPO_ROOT} in the script, not an expansion
exec_line='exec python3 -I "${REPO_ROOT}/scripts/deploy-spool.py"'
grep -qxF -- "$exec_line" "$ROOT/scripts/deploy-spool.sh" || fail "deploy-spool.sh must exec python so a cancel reaches it"
# shellcheck disable=SC2016 # literal ${GITHUB_ACTION_PATH} in action.yml, not an expansion
grep -qxF -- '      run: exec bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/deploy-spool.sh"' \
  "$ROOT/actions/deploy-spool/action.yml" || fail "action.yml must exec bash so a cancel reaches the script"
echo "OK withdraw leaves claimed and other requests alone"

# A request from someone else still waiting blocks this one, untouched.
printf '{"request_id": "other"}\n' > "$TMP/spool/request.json"
expect_fail "already waiting in the spool" SPOOL_DIR="$TMP/spool" GITHUB_RUN_ATTEMPT=7
grep -q '"other"' "$TMP/spool/request.json" || fail "another request was touched"
rm -f "$TMP/spool/request.json"
expect_fail "does not exist" SPOOL_DIR="$TMP/no-such-spool"
echo "deploy-spool tests passed"
