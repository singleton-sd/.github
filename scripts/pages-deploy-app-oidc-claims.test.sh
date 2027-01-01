#!/usr/bin/env bash
# Tests for pages-deploy-app-oidc-claims.sh with a stub curl (no network).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/pages-deploy-app-oidc-claims.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"

# A JWT whose payload holds the five claims. Header/payload are JSON, so the
# compact form starts with eyJ (the string the job log must not contain).
JWT="$(python3 -I -c '
import base64, json
def b64(obj):
    raw = json.dumps(obj, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
print(".".join((
    b64({"alg": "none", "typ": "JWT"}),
    b64({
        "sub": "repo:singleton-sd/.github:ref:refs/heads/main",
        "repository_id": "1474951541",
        "ref": "refs/heads/main",
        "event_name": "push",
        "job_workflow_ref": "singleton-sd/.github/.github/workflows/pages-deploy-app.yml@refs/heads/main",
        "aud": "api://AzureADTokenExchange",
    }),
    "sig",
)))
')"
[[ "$JWT" == eyJ* ]] || fail "fixture JWT must start with eyJ so the log search is real"

cat >"$FAKE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
url="${*: -1}"
printf '%s\n' "$url" >"${FAKE_URL_FILE:?}"
for arg in "$@"; do
  case "$arg" in
    Authorization:*) printf '%s' "$arg" >"${FAKE_AUTH_FILE:?}" ;;
  esac
done
case "$url" in
  *audience=api://AzureADTokenExchange)
    printf '{"value":"%s"}' "${FAKE_JWT:?}"
    ;;
  *)
    echo "unexpected curl url: $url" >&2
    exit 2
    ;;
esac
EOF
chmod +x "$FAKE_BIN/curl"

export PATH="$FAKE_BIN:$PATH"
export FAKE_JWT="$JWT"
export FAKE_URL_FILE="$WORKDIR/url"
export FAKE_AUTH_FILE="$WORKDIR/auth"
export ACTIONS_ID_TOKEN_REQUEST_URL="https://example.invalid/token?api-version=2.0"
export ACTIONS_ID_TOKEN_REQUEST_TOKEN="request-token"

OUT="$WORKDIR/out.txt"
run() {
  set +e
  env -u GITHUB_ENV -u GITHUB_OUTPUT -u GITHUB_PATH -u GITHUB_STATE \
    bash "$SCRIPT" >"$OUT" 2>&1
  local got=$?
  set -e
  printf '%s' "$got"
}

assert_no_token() {
  local label="$1"
  if grep -F -q -- "eyJ" "$OUT"; then
    echo "FAIL ${label}: log contains eyJ"
    cat "$OUT"
    exit 1
  fi
  if grep -F -q -- "$JWT" "$OUT"; then
    echo "FAIL ${label}: OIDC token printed"
    cat "$OUT"
    exit 1
  fi
  if grep -F -q -- "request-token" "$OUT"; then
    echo "FAIL ${label}: request token printed"
    cat "$OUT"
    exit 1
  fi
}

got="$(run)"
[ "$got" = 0 ] || { echo "FAIL happy path exit ${got}"; cat "$OUT"; exit 1; }
grep -F -q -- "sub=repo:singleton-sd/.github:ref:refs/heads/main" "$OUT" || fail "missing sub"
grep -F -q -- "repository_id=1474951541" "$OUT" || fail "missing repository_id"
grep -F -q -- "ref=refs/heads/main" "$OUT" || fail "missing ref"
grep -F -q -- "event_name=push" "$OUT" || fail "missing event_name"
grep -F -q -- "job_workflow_ref=singleton-sd/.github/.github/workflows/pages-deploy-app.yml@refs/heads/main" "$OUT" || fail "missing job_workflow_ref"
grep -F -q -- "audience=api://AzureADTokenExchange" "$FAKE_URL_FILE" || fail "curl did not request the Azure audience"
grep -F -q -- "Authorization: bearer request-token" "$FAKE_AUTH_FILE" || fail "curl did not send the request token"
assert_no_token "happy path"
echo "OK prints the five claims and never the token"

# A numeric repository_id still prints as text.
JWT_NUM="$(python3 -I -c '
import base64, json
def b64(obj):
    raw = json.dumps(obj, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
print(".".join((
    b64({"alg": "none"}),
    b64({"sub": "s", "repository_id": 99, "ref": "r", "event_name": "e", "job_workflow_ref": "j"}),
    "sig",
)))
')"
FAKE_JWT="$JWT_NUM" got="$(run)"
[ "$got" = 0 ] || { echo "FAIL numeric repository_id exit ${got}"; cat "$OUT"; exit 1; }
grep -F -q -- "repository_id=99" "$OUT" || fail "numeric repository_id not printed"
assert_no_token "numeric repository_id"
echo "OK numeric repository_id is printed as text"

# Missing claim.
JWT_MISS="$(python3 -I -c '
import base64, json
def b64(obj):
    raw = json.dumps(obj, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
print(".".join((b64({"alg": "none"}), b64({"sub": "s"}), "sig")))
')"
FAKE_JWT="$JWT_MISS" got="$(run)"
[ "$got" != 0 ] || fail "missing claim accepted"
grep -F -q -- "missing claim" "$OUT" || fail "missing claim not named"
assert_no_token "missing claim"
echo "OK missing claim fails without printing the token"

# Bad JSON body.
FAKE_JWT="not-a-jwt" got="$(run)"
[ "$got" != 0 ] || fail "bad jwt accepted"
assert_no_token "bad jwt"
echo "OK bad jwt fails without printing the token"

# Empty request URL / token fail before curl.
set +e
ACTIONS_ID_TOKEN_REQUEST_URL="" bash "$SCRIPT" >"$OUT" 2>&1
got=$?
set -e
[ "$got" != 0 ] || fail "empty URL accepted"
grep -F -q -- "id-token: write" "$OUT" || fail "empty URL did not name id-token"
echo "OK empty ACTIONS_ID_TOKEN_REQUEST_URL fails"

set +e
ACTIONS_ID_TOKEN_REQUEST_URL="https://example.invalid/token?api-version=2.0" \
  ACTIONS_ID_TOKEN_REQUEST_TOKEN="" bash "$SCRIPT" >"$OUT" 2>&1
got=$?
set -e
[ "$got" != 0 ] || fail "empty request token accepted"
echo "OK empty ACTIONS_ID_TOKEN_REQUEST_TOKEN fails"

# The deploy job prints claims before Azure login, on dry runs too.
python3 -I - "$ROOT/.github/workflows/pages-deploy-app.yml" <<'PY' || fail "workflow structure"
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
steps = wf["jobs"]["deploy"]["steps"]
names = [s.get("name") for s in steps]
claims = names.index("Print this job's OIDC claims")
login = next(i for i, s in enumerate(steps) if "azure-oidc-login" in str(s.get("uses", "")))
assert claims < login, (claims, login)
step = steps[claims]
assert "if" not in step, step
assert step["run"].strip() == "bash .github-workflows-src/scripts/pages-deploy-app-oidc-claims.sh", step["run"]
logout = names.index("Log out of Azure")
assert login < logout, (login, logout)
assert steps[logout]["if"] == "${{ always() && !inputs.dry_run && steps.newest.outputs.newest != 'false' }}", steps[logout].get("if")
PY
echo "OK deploy job prints claims before Azure login, with no if:"

echo "pages-deploy-app-oidc-claims: all cases passed"
