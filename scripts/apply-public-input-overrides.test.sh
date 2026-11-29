#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/apply-public-input-overrides.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

parse_github_env() {
  python3 - "$1" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
env = {}
lines = text.splitlines()
i = 0
while i < len(lines):
    line = lines[i]
    if "<<" in line:
        name, delim = line.split("<<", 1)
        i += 1
        body = []
        while i < len(lines) and lines[i] != delim:
            body.append(lines[i])
            i += 1
        if i >= len(lines) or lines[i] != delim:
            raise SystemExit(f"unterminated heredoc for {name}")
        env[name] = "\n".join(body)
        i += 1
        continue
    if "=" in line:
        name, value = line.split("=", 1)
        env[name] = value
    i += 1
for key in sorted(env):
    print(f"{key}={env[key]!r}")
PY
}

export GITHUB_ENV="$WORKDIR/github.env"

{
  echo "PUBLIC_TURNSTILE_SITE_KEY=from-store"
  echo "PUBLIC_LEAD_INTAKE_ENABLED=true"
  echo "PUBLIC_LEADS_API_URL=https://store.example.test"
} >"$GITHUB_ENV"

INPUT_PUBLIC_TURNSTILE_SITE_KEY="1x00000000000000000000AA" \
INPUT_PUBLIC_LEAD_INTAKE_ENABLED="" \
INPUT_PUBLIC_LEADS_API_URL="" \
bash "$SCRIPT"

parsed="$(parse_github_env "$GITHUB_ENV")"
printf '%s\n' "$parsed" | grep -F "PUBLIC_TURNSTILE_SITE_KEY='1x00000000000000000000AA'" >/dev/null \
  || fail "explicit turnstile input should win"
printf '%s\n' "$parsed" | grep -F "PUBLIC_LEAD_INTAKE_ENABLED='true'" >/dev/null \
  || fail "empty lead-intake input should leave store value"
printf '%s\n' "$parsed" | grep -F "PUBLIC_LEADS_API_URL='https://store.example.test'" >/dev/null \
  || fail "empty leads-api input should leave store value"

INPUT_PUBLIC_LEAD_INTAKE_ENABLED="false" \
INPUT_PUBLIC_TURNSTILE_SITE_KEY="" \
INPUT_PUBLIC_LEADS_API_URL="https://override.example.test" \
bash "$SCRIPT"

parsed="$(parse_github_env "$GITHUB_ENV")"
printf '%s\n' "$parsed" | grep -F "PUBLIC_LEAD_INTAKE_ENABLED='false'" >/dev/null \
  || fail "explicit lead-intake input should win"
printf '%s\n' "$parsed" | grep -F "PUBLIC_LEADS_API_URL='https://override.example.test'" >/dev/null \
  || fail "explicit leads-api input should win"

# Newline injection must not create an extra GITHUB_ENV variable.
{
  echo "PUBLIC_TURNSTILE_SITE_KEY=from-store"
  echo "PUBLIC_LEAD_INTAKE_ENABLED=true"
  echo "PUBLIC_LEADS_API_URL=https://store.example.test"
} >"$GITHUB_ENV"

INPUT_PUBLIC_TURNSTILE_SITE_KEY="" \
INPUT_PUBLIC_LEAD_INTAKE_ENABLED="" \
INPUT_PUBLIC_LEADS_API_URL="$(printf 'https://ok.example.test\nINJECTED=1')" \
bash "$SCRIPT"

parsed="$(parse_github_env "$GITHUB_ENV")"
printf '%s\n' "$parsed" | grep -F "PUBLIC_LEADS_API_URL='https://ok.example.test\nINJECTED=1'" >/dev/null \
  || fail "newline value should round-trip as one variable"
if printf '%s\n' "$parsed" | grep -q "^INJECTED="; then
  fail "newline value must not create INJECTED"
fi
if [ "$(grep -c '^PUBLIC_LEADS_API_URL<<' "$GITHUB_ENV")" -ne 1 ]; then
  fail "expected exactly one PUBLIC_LEADS_API_URL heredoc assignment"
fi

# Multi-line value round-trips intact.
{
  echo "PUBLIC_TURNSTILE_SITE_KEY=from-store"
} >"$GITHUB_ENV"

INPUT_PUBLIC_TURNSTILE_SITE_KEY="$(printf 'line one\nline two')" \
INPUT_PUBLIC_LEAD_INTAKE_ENABLED="" \
INPUT_PUBLIC_LEADS_API_URL="" \
bash "$SCRIPT"

parsed="$(parse_github_env "$GITHUB_ENV")"
printf '%s\n' "$parsed" | grep -F "PUBLIC_TURNSTILE_SITE_KEY='line one\nline two'" >/dev/null \
  || fail "multi-line value should round-trip intact"

# Value containing the delimiter text fails closed (stub od so the delimiter is known).
mkdir -p "$WORKDIR/bin"
printf '%s\n' '#!/bin/sh' 'echo 00112233445566778899aabbccddeeff' >"$WORKDIR/bin/od"
chmod +x "$WORKDIR/bin/od"

{
  echo "PUBLIC_TURNSTILE_SITE_KEY=from-store"
} >"$GITHUB_ENV"

set +e
out="$(
  PATH="$WORKDIR/bin:$PATH" \
  INPUT_PUBLIC_TURNSTILE_SITE_KEY="has ghadelim_00112233445566778899aabbccddeeff inside" \
  INPUT_PUBLIC_LEAD_INTAKE_ENABLED="" \
  INPUT_PUBLIC_LEADS_API_URL="" \
  bash "$SCRIPT" 2>&1
)"
code=$?
set -e
if [ "$code" -eq 0 ]; then
  fail "delimiter collision should fail closed"
fi
printf '%s\n' "$out" | grep -F "Failed to generate a unique GITHUB_ENV delimiter" >/dev/null \
  || fail "delimiter collision did not report failure"

echo "OK apply-public-input-overrides"
