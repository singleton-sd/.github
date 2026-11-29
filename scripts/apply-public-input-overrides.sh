#!/usr/bin/env bash
# Write non-empty public_* workflow inputs to GITHUB_ENV so they win over
# App Configuration (and over vars). Empty inputs leave existing values.
# Uses a random heredoc delimiter so a newline in a value cannot inject
# extra environment variables.
set -euo pipefail

if [ -z "${GITHUB_ENV:-}" ]; then
  echo "::error::GITHUB_ENV is not set." >&2
  exit 1
fi

write_if_set() {
  local name="$1"
  local value="$2"
  local delim
  if [ -z "$value" ]; then
    return 0
  fi
  for _ in 1 2 3 4 5; do
    delim="ghadelim_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    case "$value" in
      *"$delim"*) continue ;;
    esac
    {
      printf '%s<<%s\n' "$name" "$delim"
      printf '%s\n' "$value"
      printf '%s\n' "$delim"
    } >> "$GITHUB_ENV"
    return 0
  done
  echo "::error::Failed to generate a unique GITHUB_ENV delimiter for ${name}." >&2
  exit 1
}

write_if_set PUBLIC_TURNSTILE_SITE_KEY "${INPUT_PUBLIC_TURNSTILE_SITE_KEY:-}"
write_if_set PUBLIC_LEAD_INTAKE_ENABLED "${INPUT_PUBLIC_LEAD_INTAKE_ENABLED:-}"
write_if_set PUBLIC_LEADS_API_URL "${INPUT_PUBLIC_LEADS_API_URL:-}"
