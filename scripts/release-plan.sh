#!/usr/bin/env bash
# Plan the next self-release tag (the "Plan version" step of
# .github/workflows/self-release.yml). Inputs from the environment:
# EVENT_NAME, REPO, SHA (the target commit) and GH_TOKEN for gh; outputs go
# to $GITHUB_OUTPUT. Version arithmetic is scripts/next-release-tag.sh; this
# adds the GitHub lookups and the stale policy. Tested with a fake gh by
# scripts/release-plan.test.sh. Run from the repository root.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tags=""
commit_tags=""
if ! tag_tsv="$(gh api --paginate "repos/${REPO}/tags?per_page=100" --jq '.[] | [.name, .commit.sha] | @tsv')"; then
  echo "::error::Failed to list tags for ${REPO}; refusing to plan a release."
  exit 1
fi
while IFS=$'\t' read -r name commit_sha || [ -n "${name:-}" ]; do
  [ -z "${name:-}" ] && continue
  tags="${tags}${name}"$'\n'
  if [ "$commit_sha" = "$SHA" ]; then
    commit_tags="${commit_tags}${name}"$'\n'
  fi
done <<< "$tag_tsv"
if ! labels="$(gh api "repos/${REPO}/commits/${SHA}/pulls" --jq '[.[].labels[].name] | unique | join(" ")')"; then
  echo "::error::Failed to read pull request labels for ${SHA}."
  exit 1
fi
echo "Existing tags:"
printf '%s' "$tags" | sed '/^$/d' || true
echo "Labels: ${labels:-none}"
latest="$(TAGS="$tags" PRINT_LATEST=1 bash "${SCRIPTS}/next-release-tag.sh")"
latest_compare=""
if [ -n "$latest" ]; then
  if ! latest_compare="$(gh api "repos/${REPO}/compare/${latest}...${SHA}" --jq .status)"; then
    echo "::error::Failed to compare ${latest}...${SHA}; refusing to plan a release."
    exit 1
  fi
  echo "Latest version tag ${latest}; compare ${latest}...${SHA}: ${latest_compare}"
fi
result="$(TAGS="$tags" LABELS="$labels" COMMIT_TAGS="$commit_tags" LATEST_COMPARE="$latest_compare" bash "${SCRIPTS}/next-release-tag.sh")"
status="${result%% *}"
tag="${result#* }"
echo "Plan: ${result}"
if [ "$status" = stale ]; then
  msg="${SHA} is not ahead of ${tag} (${latest_compare:-unknown}); a newer version would point at an older commit. Not tagging and not moving v1."
  # behind: a late run for an older main commit; skipping is right.
  # diverged: the latest tag is not on main's history (a stray or
  # hand-pushed tag); every later release would stall, so fail red.
  if [ "$EVENT_NAME" = workflow_dispatch ] || [ "$latest_compare" != behind ]; then
    echo "::error::${msg}"
    if [ "$latest_compare" = diverged ]; then
      echo "::error::${tag} is not on main's history. Delete or replace that tag (with Pato's OK) so releases can continue."
    fi
    exit 1
  fi
  echo "::notice::${msg}"
  {
    echo "status=${status}"
    echo "tag=${tag}"
    echo "v1_before="
    echo "v1_note=no (target is not ahead of ${tag})"
    echo "need_version=false"
    echo "need_v1=false"
  } >> "$GITHUB_OUTPUT"
  exit 0
fi
v1_sha=""
if v1_sha="$(gh api "repos/${REPO}/commits/v1" --jq .sha 2>/dev/null)"; then
  echo "Current v1 -> ${v1_sha}"
else
  v1_sha=""
  echo "v1 tag is absent"
fi
need_version=false
need_v1=false
v1_note="no (already at this commit)"
if [ "$status" = create ]; then
  need_version=true
fi
if [ -z "$v1_sha" ]; then
  need_v1=true
elif [ "$v1_sha" != "$SHA" ]; then
  if ! cmp_v1="$(gh api "repos/${REPO}/compare/${SHA}...${v1_sha}")"; then
    echo "::error::Failed to compare ${SHA}...${v1_sha}; refusing to plan a v1 move."
    exit 1
  fi
  v1_status="$(printf '%s' "$cmp_v1" | jq -r .status)"
  v1_behind="$(printf '%s' "$cmp_v1" | jq -r .behind_by)"
  if [ "$v1_status" = ahead ] && [ "$v1_behind" = 0 ]; then
    echo "Skipping v1 move: ${SHA} is an ancestor of current v1 ${v1_sha}"
    v1_note="no (target is an ancestor of current v1; not moving backward)"
  else
    need_v1=true
  fi
fi
{
  echo "status=${status}"
  echo "tag=${tag}"
  echo "v1_before=${v1_sha}"
  echo "v1_note=${v1_note}"
  echo "need_version=${need_version}"
  echo "need_v1=${need_v1}"
} >> "$GITHUB_OUTPUT"
