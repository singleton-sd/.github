#!/usr/bin/env bash
# Tests for app-verify-merge-ref.sh (.github#55) against a local bare repo
# that carries refs/pull/<n>/head and refs/pull/<n>/merge like GitHub does.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_NOSYSTEM=1 HOME="$tmp/home"
mkdir -p "$HOME"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

# origin: main has a.txt; the PR branch adds b.txt; main then adds base.txt,
# a change that exists only in the merge result.
git init -q --bare "$tmp/origin.git"
git -C "$tmp/origin.git" config uploadpack.allowAnySHA1InWant true
git init -q "$tmp/src"
cd "$tmp/src"
echo a > a.txt && git add a.txt && git commit -qm base
git checkout -qb feature
echo b > b.txt && git add b.txt && git commit -qm feature
head1="$(git rev-parse HEAD)"
git checkout -q main
echo main-only > base.txt && git add base.txt && git commit -qm main-moved
git merge -q --no-ff -m merge1 feature
merge1="$(git rev-parse HEAD)"
git reset -q --hard HEAD~1
# A second head on the branch, whose merge ref GitHub has not recomputed.
git checkout -q feature
echo b2 > b2.txt && git add b2.txt && git commit -qm feature2
head2="$(git rev-parse HEAD)"
git push -q "$tmp/origin.git" main feature
git push -q "$tmp/origin.git" "${head1}:refs/pull/7/head" "${merge1}:refs/pull/7/merge"
# PR 8: head2 with a stale merge ref (still merges head1).
git push -q "$tmp/origin.git" "${head2}:refs/pull/8/head" "${merge1}:refs/pull/8/merge"
# PR 9: head1, no merge ref (a conflict).
git push -q "$tmp/origin.git" "${head1}:refs/pull/9/head"

pass=0
run() { # sha pr event -> exit status; output in $tmp/out, checkout in $tmp/ws
  rm -rf "$tmp/ws"
  # Like actions/checkout: one commit, depth 1, detached.
  git init -q "$tmp/ws"
  git -C "$tmp/ws" fetch -q --depth=1 "file://$tmp/origin.git" "$1"
  git -C "$tmp/ws" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
  : > "$tmp/gh_out"
  (cd "$tmp/ws" && GITHUB_SHA="$1" PR_NUMBER="$2" EVENT="$3" GITHUB_REPOSITORY=o/r \
    MERGE_REF_REMOTE="file://$tmp/origin.git" MERGE_REF_ATTEMPTS=2 MERGE_REF_WAIT_SECONDS=0 \
    GITHUB_API_URL="${API_URL:-}" GITHUB_OUTPUT="$tmp/gh_out" TOKEN="${TEST_TOKEN:-}" bash "$here/app-verify-merge-ref.sh") > "$tmp/out" 2>&1
}
expect() { # desc status sha pr event [grep-pattern]
  local st=0
  run "$3" "$4" "$5" || st=$?
  if [ "$st" -ne "$2" ]; then echo "FAIL: $1 (exit $st)"; cat "$tmp/out"; exit 1; fi
  if [ -n "${6:-}" ] && ! grep -q -- "$6" "$tmp/out"; then echo "FAIL: $1 (output)"; cat "$tmp/out"; exit 1; fi
  pass=$((pass + 1))
}
head_is() { # desc sha
  [ "$(git -C "$tmp/ws" rev-parse HEAD)" = "$2" ] || { echo "FAIL: $1"; exit 1; }
}

expect "no pr_number: nothing changes" 0 "$head2" "" workflow_dispatch "pr_number not set"
head_is "checkout changed without pr_number" "$head2"
expect "pr_number on pull_request: notice only" 0 "$head2" 7 pull_request "workflow_dispatch runs only"
head_is "checkout changed on pull_request" "$head2"
for bad in 0 07 -1 "7 " 1e3 "7;id" 12345678901; do
  expect "invalid pr_number '${bad}'" 1 "$head2" "$bad" workflow_dispatch "digits only"
done

# The match: the merge result is checked out, including main's change.
expect "head matches: merge ref checked out" 0 "$head1" 7 workflow_dispatch "Checked out refs/pull/7/merge"
head_is "HEAD is not the merge commit" "$merge1"
[ -f "$tmp/ws/base.txt" ] && [ -f "$tmp/ws/b.txt" ] || { echo "FAIL: merge result missing base or head files"; exit 1; }
grep -qx "merge_sha=${merge1}" "$tmp/gh_out" || { echo "FAIL: merge_sha output"; cat "$tmp/gh_out"; exit 1; }
base="$(git -C "$tmp/src" rev-parse main)"
grep -qx "base_sha=${base}" "$tmp/gh_out" || { echo "FAIL: base_sha output"; cat "$tmp/gh_out"; exit 1; }

expect "head mismatch (wrong pr_number) fails" 1 "$head2" 7 workflow_dispatch "not the dispatched commit"
head_is "checkout changed on mismatch" "$head2"
expect "stale merge ref fails" 1 "$head2" 8 workflow_dispatch "does not merge the dispatched commit"
head_is "checkout changed on stale ref" "$head2"
[ ! -s "$tmp/gh_out" ] || { echo "FAIL: outputs written on failure"; exit 1; }
expect "no merge ref (conflict) fails" 1 "$head1" 9 workflow_dispatch "has no merge ref"
expect "unknown pull request fails" 1 "$head1" 404 workflow_dispatch "does not exist"
expect "failure names the fix" 1 "$head1" 9 workflow_dispatch "merge the base branch into the pull request"

# A lagging merge ref makes each attempt read the PR from the API (a stub
# curl here), which asks GitHub to recompute the test merge; the token goes
# in a header, never the URL. Not when the head itself does not match.
mkdir -p "$tmp/curlbin"
printf '#!/usr/bin/env bash\necho "$*" >> "%s"\nexit 22\n' "$tmp/curl.log" > "$tmp/curlbin/curl"
chmod +x "$tmp/curlbin/curl"
: > "$tmp/curl.log"
PATH="$tmp/curlbin:$PATH" API_URL=http://api.test TEST_TOKEN=tok expect "stale merge ref with API: still fails" 1 "$head2" 8 workflow_dispatch "does not merge the dispatched commit"
[ "$(grep -c 'http://api.test/repos/o/r/pulls/8$' "$tmp/curl.log")" -eq 2 ] || { echo "FAIL: expected one API read per attempt"; cat "$tmp/curl.log"; exit 1; }
grep -q 'Authorization: Bearer tok' "$tmp/curl.log" || { echo "FAIL: token header missing"; exit 1; }
: > "$tmp/curl.log"
PATH="$tmp/curlbin:$PATH" API_URL=http://api.test expect "no merge ref with API: still fails" 1 "$head1" 9 workflow_dispatch "has no merge ref"
grep -q 'pulls/9$' "$tmp/curl.log" || { echo "FAIL: no API read for a missing merge ref"; exit 1; }
! grep -q Authorization "$tmp/curl.log" || { echo "FAIL: header sent without a token"; exit 1; }
: > "$tmp/curl.log"
PATH="$tmp/curlbin:$PATH" API_URL=http://api.test expect "head mismatch with API" 1 "$head2" 7 workflow_dispatch "not the dispatched commit"
[ ! -s "$tmp/curl.log" ] || { echo "FAIL: API read on a head mismatch"; exit 1; }

# Retries: GitHub recomputes the merge ref between two attempts (the stub
# sleep moves it).
cd "$tmp/src"
git checkout -q main
git merge -q --no-ff -m merge2 feature
merge2="$(git rev-parse HEAD)"
git push -q "$tmp/origin.git" "HEAD:refs/heads/merge2-holder" "${head2}:refs/pull/10/head" "${merge1}:refs/pull/10/merge"
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\ngit --git-dir="%s" update-ref refs/pull/10/merge %s\n' "$tmp/origin.git" "$merge2" > "$tmp/bin/sleep"
chmod +x "$tmp/bin/sleep"
cd "$here"
PATH="$tmp/bin:$PATH" expect "merge ref recomputed on a retry" 0 "$head2" 10 workflow_dispatch "Checked out refs/pull/10/merge"
head_is "retry did not check out the new merge ref" "$merge2"

echo "app-verify-merge-ref: ${pass} checks passed"
