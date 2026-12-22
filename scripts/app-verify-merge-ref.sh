#!/usr/bin/env bash
# Check out the pull request's merge result in app-verify.yml (.github#55;
# Pato, 18 Dec 2026, about 3:50 PM AEDT, option A).
#
# autofix.yml starts the caller's CI with workflow_dispatch after its push.
# That run checks out the branch, not refs/pull/<n>/merge, so a break that
# only exists once main is merged in would still show green. With pr_number
# set on a workflow_dispatch run, this script:
#   1. checks that refs/pull/<n>/head is the dispatched commit (GITHUB_SHA),
#      so a wrong or stale pr_number never swaps in other code;
#   2. fetches refs/pull/<n>/merge and checks that its second parent is that
#      same commit (GitHub recomputes the merge ref after a push; until then
#      it still merges the old head);
#   3. checks the merge commit out, detached, in the current directory.
# Both checks are retried while GitHub catches up (about 2.5 minutes); while
# the merge ref lags, each attempt also reads the pull request from the API,
# which asks GitHub to recompute its test merge (best effort: a 403 for a
# token without pull-requests: read is ignored). If they never hold (the PR
# has a merge conflict, or is closed), the run fails instead of verifying the
# wrong code. Runs before any caller code.
#
# Env: EVENT (github.event_name), PR_NUMBER (the input; empty: nothing to
# do), GITHUB_SHA, GITHUB_SERVER_URL, GITHUB_REPOSITORY, TOKEN (contents:
# read; empty for a public repo), GITHUB_API_URL (empty: no API nudge),
# optional MERGE_REF_REMOTE (tests), MERGE_REF_ATTEMPTS (default 30),
# MERGE_REF_WAIT_SECONDS (default 5).
# Writes merge_sha, base_sha to GITHUB_OUTPUT when it checks one out.
set -euo pipefail

pr="${PR_NUMBER:-}"
if [ -z "$pr" ]; then
  echo "pr_number not set: verifying the checked-out commit."
  exit 0
fi
if ! [[ "$pr" =~ ^[1-9][0-9]{0,9}$ ]]; then
  echo "::error::pr_number must be a pull request number (digits only), got '${pr}'."
  exit 1
fi
if [ "${EVENT:-}" != "workflow_dispatch" ]; then
  echo "::notice::pr_number is used on workflow_dispatch runs only; this ${EVENT:-unknown} run verifies the commit it checked out."
  exit 0
fi
sha="${GITHUB_SHA:-}"
if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::GITHUB_SHA is missing or malformed."
  exit 1
fi
remote="${MERGE_REF_REMOTE:-${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:?}}"
attempts="${MERGE_REF_ATTEMPTS:-30}"
wait_s="${MERGE_REF_WAIT_SECONDS:-5}"

git_auth=()
if [ -n "${TOKEN:-}" ]; then
  auth="$(printf 'x-access-token:%s' "${TOKEN}" | base64 -w0)"
  echo "::add-mask::${auth}"
  host="${GITHUB_SERVER_URL:-https://github.com}"
  git_auth=(-c "http.${host}/.extraheader=AUTHORIZATION: basic ${auth}")
fi

# Reading the pull request makes GitHub recompute a stale test merge.
nudge() {
  [ -n "${GITHUB_API_URL:-}" ] || return 0
  local h=()
  [ -n "${TOKEN:-}" ] && h=(-H "Authorization: Bearer ${TOKEN}")
  curl -sS -o /dev/null --max-time 10 "${h[@]}" -H "Accept: application/vnd.github+json" \
    "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/pulls/${pr}" 2> /dev/null || true
}

head_ref="refs/pull/${pr}/head"
merge_ref="refs/pull/${pr}/merge"
reason=""
merge=""
for ((i = 1; i <= attempts; i++)); do
  [ "$i" -gt 1 ] && sleep "$wait_s"
  refs="$(git "${git_auth[@]}" ls-remote "$remote" "$head_ref" "$merge_ref")" || {
    reason="could not list ${head_ref} and ${merge_ref}"
    continue
  }
  head="$(awk -v r="$head_ref" '$2 == r { print $1 }' <<< "$refs")"
  merge="$(awk -v r="$merge_ref" '$2 == r { print $1 }' <<< "$refs")"
  if [ -z "$head" ]; then
    reason="pull request #${pr} does not exist in this repository"
    continue
  fi
  if [ "$head" != "$sha" ]; then
    reason="pull request #${pr} head is ${head}, not the dispatched commit ${sha} (wrong pr_number, or the branch moved)"
    continue
  fi
  if [ -z "$merge" ]; then
    reason="pull request #${pr} has no merge ref (a merge conflict, or the pull request is closed)"
    nudge
    continue
  fi
  if ! git "${git_auth[@]}" fetch --no-tags --depth=1 -q "$remote" "+${merge_ref}:refs/remotes/pull/${pr}/merge"; then
    reason="could not fetch ${merge_ref}"
    continue
  fi
  fetched="$(git rev-parse "refs/remotes/pull/${pr}/merge")"
  # Raw parents from the object itself: a shallow fetch hides them from
  # rev-parse.
  parents="$(git cat-file -p "$fetched" | sed -n 's/^parent //p')"
  base="$(sed -n 1p <<< "$parents")"
  second="$(sed -n 2p <<< "$parents")"
  if [ "$second" != "$sha" ]; then
    reason="${merge_ref} (${fetched}) does not merge the dispatched commit yet (GitHub has not recomputed it, or the pull request has a merge conflict)"
    nudge
    continue
  fi
  git -c advice.detachedHead=false checkout -q --detach "$fetched"
  echo "Checked out ${merge_ref} ${fetched}: base ${base} + head ${sha}."
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    { echo "merge_sha=${fetched}"; echo "base_sha=${base}"; } >> "$GITHUB_OUTPUT"
  fi
  exit 0
done
echo "::error::Cannot verify the merge result of #${pr}: ${reason}. Nothing was verified; merge the base branch into the pull request, or re-run once GitHub has updated the merge ref."
exit 1
