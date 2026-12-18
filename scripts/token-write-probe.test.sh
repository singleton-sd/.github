#!/usr/bin/env bash
# Tests for token-write-probe.sh (#56) with a stub curl on PATH.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
cat > "$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_LOG"
printf '%s' "$STUB_CODE"
STUB
cat > "$tmp/bin/sleep" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x "$tmp/bin/curl" "$tmp/bin/sleep"

run() { # code expect -> exit status
  STUB_CODE="$1" STUB_LOG="$tmp/log" PATH="$tmp/bin:$PATH" TOKEN=t REPO=o/r \
    GITHUB_RUN_ID=77 GITHUB_RUN_ATTEMPT=2 \
    bash "$here/token-write-probe.sh" "$2" > "$tmp/out" 2>&1
}

pass=0
check() { # desc expected-status code expect
  local st=0
  run "$3" "$4" || st=$?
  if [ "$st" -ne "$2" ]; then echo "FAIL: $1 (exit $st)"; cat "$tmp/out"; exit 1; fi
  pass=$((pass + 1))
}
check "read token, expect 403" 0 403 403
check "write token, expect 422" 0 422 422
check "write token where read-only expected" 1 422 403
check "read token where write expected" 1 403 422
: > "$tmp/log"
check "server error retried then fails" 1 500 403
[ "$(wc -l < "$tmp/log")" -eq 3 ] || { echo "FAIL: expected 3 attempts"; exit 1; }
grep -Eq -- '-X DELETE .*/repos/o/r/git/refs/heads/autofix-write-probe-absent-77-2-[0-9a-f]{16}$' "$tmp/log" || { echo "FAIL: probe request changed"; cat "$tmp/log"; exit 1; }
# Retries reuse one name; a new run gets a new one.
[ "$(sort -u "$tmp/log" | wc -l)" -eq 1 ] || { echo "FAIL: retries changed the probe ref"; exit 1; }
check "second run" 0 403 403
[ "$(sort -u "$tmp/log" | wc -l)" -eq 2 ] || { echo "FAIL: probe ref not unique per run"; exit 1; }
echo "OK token-write-probe: ${pass} cases"
