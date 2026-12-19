#!/usr/bin/env bash
# Every job in a shared (caller-facing) workflow routes by inputs.runs_on or
# inputs.docker_runs_on, so private callers land on the coolify-1 runners
# (.github#70). self-* workflows run in this public repo and stay hosted.
# app-image.yml waits for skopeo and buildx on singleton-ci-docker.
set -euo pipefail
cd "$(dirname "$0")/.."
SKIP_RE='^\.github/workflows/(self-[a-z-]+|app-image)\.yml$'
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
