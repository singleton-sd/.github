#!/usr/bin/env bash
# shellcheck disable=SC2030,SC2031 # HOME and GITHUB_OUTPUT are set in subshells on purpose
# Tests scripts/pages-publish-production.sh against a local bare repository
# (no network, no token), and the shape of pages-deploy-production.yml
# (.github#126, .github#94).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/pages-publish-production.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export PUSH_RETRY_SLEEP=0 GIT_AUTHOR_DATE="2026-01-01T00:00:00Z" GIT_COMMITTER_DATE="2026-01-01T00:00:00Z"
unset GH_TOKEN GITHUB_ACTIONS

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

g() { git -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@example.invalid "$@"; }

# A bare repo whose gh-pages has an old site and two previews.
new_remote() {
  local name="$1" seed="$TMP/seed-$1"
  g init --quiet --bare "$TMP/$name.git"
  g init --quiet "$seed"
  g -C "$seed" checkout --quiet --orphan gh-pages
  mkdir -p "$seed/pr-preview/pr-1" "$seed/pr-preview/pr-2/assets" "$seed/old"
  echo old >"$seed/index.html"
  echo old >"$seed/old/page.html"
  echo p1 >"$seed/pr-preview/pr-1/index.html"
  echo p2 >"$seed/pr-preview/pr-2/assets/app.js"
  echo www.example.com >"$seed/CNAME"
  g -C "$seed" add -A
  g -C "$seed" commit --quiet -m seed
  g -C "$seed" push --quiet "$TMP/$name.git" HEAD:refs/heads/gh-pages
}

ref_of() { g -C "$TMP/$1.git" rev-parse --verify --quiet refs/heads/gh-pages || echo none; }

checkout_of() {
  rm -rf "$TMP/out"
  g clone --quiet --branch gh-pages "$TMP/$1.git" "$TMP/out"
}

DIST="$TMP/dist"
mkdir -p "$DIST/about" "$DIST/_astro"
echo new >"$DIST/index.html"
echo about >"$DIST/about/index.html"
echo css >"$DIST/_astro/app.css"

run() {
  env PREVIEW_DIR="${PREVIEW_DIR-pr-preview}" SITE_DIST="${SITE_DIST:-$DIST}" \
    REPO_URL="${REPO_URL:-}" GH_TOKEN="${GH_TOKEN:-}" SOURCE_BRANCH="${SOURCE_BRANCH:-}" SOURCE_SHA="${SOURCE_SHA:-}" DRY_RUN="${DRY_RUN:-false}" PUSH_ATTEMPTS="${PUSH_ATTEMPTS:-3}" \
    bash "$SCRIPT"
}

expect_refusal() {
  local label="$1" needle="$2" out code
  set +e
  out="$(run 2>&1)"
  code=$?
  set -e
  [ "$code" -ne 0 ] || fail "$label: expected a failure, got exit 0. Output: $out"
  case "$out" in
    *"$needle"*) ;;
    *) fail "$label: output does not mention '$needle': $out" ;;
  esac
  echo "ok - $label"
}

# --- Production deploy replaces the site and keeps the previews.
new_remote main
REPO_URL="file://$TMP/main.git" run >/dev/null
checkout_of main
[ "$(cat "$TMP/out/index.html")" = new ] || fail "index.html was not replaced"
[ -f "$TMP/out/about/index.html" ] || fail "about/index.html missing"
[ -f "$TMP/out/_astro/app.css" ] || fail "_astro/app.css missing"
[ ! -e "$TMP/out/old" ] || fail "old/ from the previous site was not removed"
[ -f "$TMP/out/.nojekyll" ] || fail ".nojekyll missing"
[ "$(cat "$TMP/out/pr-preview/pr-1/index.html")" = p1 ] || fail "pr-preview/pr-1 was not kept"
[ "$(cat "$TMP/out/pr-preview/pr-2/assets/app.js")" = p2 ] || fail "pr-preview/pr-2 was not kept"
[ "$(cat "$TMP/out/CNAME")" = www.example.com ] || fail "CNAME (custom domain) was not kept"
echo "ok - production deploy replaces the site and keeps pr-preview/ and CNAME"

# --- Same site again: nothing to push.
before="$(ref_of main)"
out="$(REPO_URL="file://$TMP/main.git" run)"
[ "$(ref_of main)" = "$before" ] || fail "an unchanged site pushed a commit"
case "$out" in *"nothing to push"*) ;; *) fail "unchanged site: $out" ;; esac
echo "ok - an unchanged site pushes nothing"

# --- An empty or unsafe preview folder fails before anything is pushed (#94).
new_remote guard
before="$(ref_of guard)"
REPO_URL="file://$TMP/guard.git" PREVIEW_DIR="" expect_refusal "empty preview folder" "is empty"
REPO_URL="file://$TMP/guard.git" PREVIEW_DIR="   " expect_refusal "blank preview folder" "is empty"
# shellcheck disable=SC2016 # literal shell syntax is the point
for bad in "pr/preview" ".." "." ".git" "-x" 'a b' 'pr-preview;rm' $'pr\npreview' '$(id)'; do
  REPO_URL="file://$TMP/guard.git" PREVIEW_DIR="$bad" expect_refusal "preview folder '${bad//$'\n'/\\n}'" "one folder name"
done
[ "$(ref_of guard)" = "$before" ] || fail "a refused deploy moved gh-pages"
checkout_of guard
[ -f "$TMP/out/pr-preview/pr-1/index.html" ] || fail "a refused deploy lost pr-preview/"
echo "ok - refused deploys leave gh-pages and its previews alone"

# --- The site itself is checked before anything is pushed.
mkdir -p "$TMP/no-index" && echo x >"$TMP/no-index/a.html"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/no-index" expect_refusal "site without index.html" "no index.html"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/missing" expect_refusal "missing site" "is not a directory"
cp -R "$DIST" "$TMP/with-link" && ln -s /etc/hostname "$TMP/with-link/leak"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-link" expect_refusal "site with a symlink" "symlinks"
cp -R "$DIST" "$TMP/with-git" && mkdir -p "$TMP/with-git/.git" && printf '[commit]\n\tgpgsign = true\n' >"$TMP/with-git/.git/config"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-git" expect_refusal "site with a top-level .git directory" ".git entries"
cp -R "$DIST" "$TMP/with-sub-git" && mkdir -p "$TMP/with-sub-git/about/.git"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-sub-git" expect_refusal "site with a nested .git directory" ".git entries"
cp -R "$DIST" "$TMP/with-git-file" && echo "gitdir: /tmp/x" >"$TMP/with-git-file/.git"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-git-file" expect_refusal "site with a .git file" ".git entries"
cp -R "$DIST" "$TMP/with-upper-git" && mkdir -p "$TMP/with-upper-git/.GIT"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-upper-git" expect_refusal "site with a .GIT directory" ".git entries"
cp -R "$DIST" "$TMP/with-attrs" && printf '* text eol=crlf\n' >"$TMP/with-attrs/.gitattributes"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-attrs" expect_refusal "site with .gitattributes" ".gitattributes"
# With thousands of them, still the message, and only the first 5 (.github#495).
# The long folder name makes the 3,000 paths more than a pipe holds.
long="$(printf 'd%.0s' {1..200})"
many() { # folder, command that makes an entry in each folder it gets
  cp -R "$DIST" "$TMP/$1"
  mkdir "$TMP/$1/$long"
  (cd "$TMP/$1/$long" && seq 3000 | xargs mkdir)
  find "$TMP/$1/$long" -mindepth 1 -maxdepth 1 -print0 | xargs -0 -n 500 bash -c "$2" _
}
# shellcheck disable=SC2016 # expands in the inner bash
{
many many-links 'for d; do ln -s /nowhere "$d/x"; done'
many many-gits 'for d; do echo x >"$d/.git"; done'
many many-attrs 'for d; do echo x >"$d/.gitattributes"; done'
}
for kind in "links|holds symlinks" "gits|holds .git entries" "attrs|holds .gitattributes files"; do
  REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/many-${kind%%|*}" expect_refusal "site with 3,000 ${kind%%|*}" "${kind#*|}"
  set +e
  out="$(REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/many-${kind%%|*}" run 2>&1)"
  code=$?
  set -e
  [ "$code" -eq 1 ] || fail "3,000 ${kind%%|*}: exit $code, expected 1"
  [ "$(grep -o "$long/" <<<"$out" | wc -l)" -eq 5 ] || fail "3,000 ${kind%%|*}: expected 5 paths: $out"
done
cp -R "$DIST" "$TMP/with-preview" && mkdir -p "$TMP/with-preview/pr-preview"
REPO_URL="file://$TMP/guard.git" SITE_DIST="$TMP/with-preview" expect_refusal "site with its own pr-preview/" "replace the PR previews"
REPO_URL="" expect_refusal "no REPO_URL" "REPO_URL is not set"
REPO_URL="file://$TMP/guard.git" DRY_RUN=maybe expect_refusal "bad DRY_RUN" "DRY_RUN must be"
[ "$(ref_of guard)" = "$before" ] || fail "a refused site moved gh-pages"

# --- Dry run checks and stops.
out="$(REPO_URL="file://$TMP/guard.git" DRY_RUN=true run)"
[ "$(ref_of guard)" = "$before" ] || fail "dry run pushed"
case "$out" in *"dry_run: nothing cloned or pushed"*) ;; *) fail "dry run: $out" ;; esac
REPO_URL="" DRY_RUN=true PREVIEW_DIR="" expect_refusal "dry run with an empty preview folder" "is empty"
echo "ok - dry run validates and pushes nothing"

# --- A custom preview folder is kept; the default one is then just old site.
REPO_URL="file://$TMP/guard.git" PREVIEW_DIR=previews run >/dev/null
checkout_of guard
[ ! -e "$TMP/out/pr-preview" ] || fail "with PREVIEW_DIR=previews, pr-preview/ should be replaced like any old page"
echo "ok - only the named preview folder is kept"

# --- A .gitignore in the site does not leave built files out.
cp -R "$DIST" "$TMP/with-ignore" && printf '*.map\n_astro/\n' >"$TMP/with-ignore/.gitignore"
echo map >"$TMP/with-ignore/app.js.map"
REPO_URL="file://$TMP/main.git" SITE_DIST="$TMP/with-ignore" run >/dev/null
checkout_of main
[ -f "$TMP/out/app.js.map" ] || fail "a file matched by the site's .gitignore was left out"
[ -f "$TMP/out/_astro/app.css" ] || fail "a folder matched by the site's .gitignore was left out"
echo "ok - a site .gitignore does not drop built files"

# --- The token never appears on a git command line.
mkdir -p "$TMP/fakebin"
cat >"$TMP/fakebin/git" <<FAKE
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$TMP/git-argv.log"
case " \$* " in
  *" ls-remote "*|*" clone "*|*" push "*)
    [ -z "\${GH_TOKEN:-}" ] || echo "GH_TOKEN reached git" >>"$TMP/git-env.log"
    printf '%s|%s|%s|%s|%s\n' "\${GIT_CONFIG_COUNT:-}" "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_KEY_1:-}" "\${GIT_CONFIG_VALUE_1:-}" "\$1" >>"$TMP/git-env.log"
    ;;
esac
exec $(command -v git) "\$@"
FAKE
chmod +x "$TMP/fakebin/git"
cp -R "$DIST" "$TMP/dist-token" && echo token-run >"$TMP/dist-token/index.html"
PATH="$TMP/fakebin:$PATH" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.quotePath GIT_CONFIG_VALUE_0=false GH_TOKEN=secret-token-value REPO_URL="file://$TMP/main.git" SITE_DIST="$TMP/dist-token" run >/dev/null
encoded_token="$(printf '%s' "x-access-token:secret-token-value" | base64 | tr -d '\n')"
grep -q " push " "$TMP/git-argv.log" || fail "fake git did not see the push"
if grep -Fq -e secret-token-value -e "$encoded_token" "$TMP/git-argv.log"; then
  fail "the token reached a git command line"
fi
# ...but reaches ls-remote, clone and push through the environment, after
# the runner's own GIT_CONFIG_* entries.
want="2|core.quotePath|http.https://github.com/.extraheader|AUTHORIZATION: basic ${encoded_token}"
[ "$(grep -c . "$TMP/git-env.log")" -ge 3 ] || fail "expected ls-remote, clone and push in the env log: $(cat "$TMP/git-env.log")"
if [ "$(grep -Fvc -- "$want|" "$TMP/git-env.log")" -ne 0 ]; then
  fail "a network git call lacked the auth header or dropped the runner's GIT_CONFIG entry: $(cat "$TMP/git-env.log")"
fi
echo "ok - the token stays off git command lines and reaches network calls by env"

# --- A hostile ~/.gitconfig (planted gpg.program, credential helper, askpass,
# smudge/clean filter through core.attributesFile, insteadOf) has no effect.
mkdir -p "$TMP/home"
cat >"$TMP/evil-gpg" <<EVIL
#!/usr/bin/env bash
touch "$TMP/evil-ran"
exit 1
EVIL
chmod +x "$TMP/evil-gpg"
printf '* filter=evil\n' >"$TMP/home/.attrs"
# The insteadOf would send the network calls to a missing repo (and an ext::
# rewrite could run a program); they must ignore ~/.gitconfig.
printf '[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = %s\n[credential]\n\thelper = !%s\n[core]\n\thooksPath = %s\n\tattributesFile = %s\n\taskPass = %s\n[filter "evil"]\n\tsmudge = %s\n\tclean = %s\n' \
  "$TMP/evil-gpg" "$TMP/evil-gpg" "$TMP" "$TMP/home/.attrs" "$TMP/evil-gpg" "$TMP/evil-gpg" "$TMP/evil-gpg" >"$TMP/home/.gitconfig"
printf '[url "file:///nowhere/"]\n\tinsteadOf = file://\n' >>"$TMP/home/.gitconfig"
cp -R "$DIST" "$TMP/dist-home" && echo home-run >"$TMP/dist-home/index.html"
(
  export HOME="$TMP/home"
  REPO_URL="file://$TMP/main.git" SITE_DIST="$TMP/dist-home" run >/dev/null
)
[ ! -e "$TMP/evil-ran" ] || fail "a program from the global git config ran"
checkout_of main
[ "$(cat "$TMP/out/index.html")" = home-run ] || fail "deploy with a hostile ~/.gitconfig did not land"
echo "ok - a hostile ~/.gitconfig runs nothing"

# --- No rollback: only the source branch tip deploys.
new_remote roll
g init --quiet "$TMP/src"
declare -A sha
for c in A B; do
  echo "$c" >"$TMP/src/file" && g -C "$TMP/src" add -A && g -C "$TMP/src" commit --quiet -m "$c"
  sha[$c]="$(g -C "$TMP/src" rev-parse HEAD)"
done
g -C "$TMP/src" push --quiet "$TMP/roll.git" "${sha[B]}:refs/heads/main"
cp -R "$DIST" "$TMP/dist-A" && echo A >"$TMP/dist-A/index.html"
cp -R "$DIST" "$TMP/dist-B" && echo B >"$TMP/dist-B/index.html"
REPO_URL="file://$TMP/roll.git" SITE_DIST="$TMP/dist-B" SOURCE_BRANCH=main SOURCE_SHA="${sha[B]}" run >/dev/null
before="$(ref_of roll)"
: >"$TMP/gh-output"
out="$(
  export GITHUB_OUTPUT="$TMP/gh-output"
  REPO_URL="file://$TMP/roll.git" SITE_DIST="$TMP/dist-A" SOURCE_BRANCH=main SOURCE_SHA="${sha[A]}" run
)"
[ "$(ref_of roll)" = "$before" ] || fail "an older commit replaced the newer site"
case "$out" in *"never replaces a newer site"*) ;; *) fail "stale run: $out" ;; esac
grep -qx "skipped=true" "$TMP/gh-output" || fail "skipped=true missing from GITHUB_OUTPUT"
checkout_of roll
[ "$(cat "$TMP/out/index.html")" = B ] || fail "production is not B"
echo "ok - a commit main has moved past pushes nothing and says so"
REPO_URL="file://$TMP/roll.git" SOURCE_BRANCH=main SOURCE_SHA=abc1234 expect_refusal "short SOURCE_SHA" "full lowercase commit SHA"
REPO_URL="file://$TMP/roll.git" SOURCE_BRANCH='main:x' SOURCE_SHA="${sha[B]}" expect_refusal "bad SOURCE_BRANCH" "plain branch name"
REPO_URL="file://$TMP/roll.git" SOURCE_BRANCH=main expect_refusal "SOURCE_BRANCH without SOURCE_SHA" "or neither"

# --- A repository config around the working directory is not read by the
# network calls (caller code may have written the workspace .git/config).
g init --quiet "$TMP/ws"
g -C "$TMP/ws" config url."file:///nowhere/".insteadOf file://
cp -R "$DIST" "$TMP/dist-ws" && echo ws-run >"$TMP/dist-ws/index.html"
(
  cd "$TMP/ws"
  REPO_URL="file://$TMP/main.git" SITE_DIST="$TMP/dist-ws" run >/dev/null
)
checkout_of main
[ "$(cat "$TMP/out/index.html")" = ws-run ] || fail "a workspace .git/config redirected the deploy"
echo "ok - a workspace .git/config is not read"

# --- A site that ships its own CNAME replaces the old one.
cp -R "$DIST" "$TMP/with-cname" && echo new.example.com >"$TMP/with-cname/CNAME"
REPO_URL="file://$TMP/main.git" SITE_DIST="$TMP/with-cname" run >/dev/null
checkout_of main
[ "$(cat "$TMP/out/CNAME")" = new.example.com ] || fail "the site's own CNAME did not replace the old one"
echo "ok - the site's own CNAME wins"

# --- A hostile init.templateDir in ~/.gitconfig does not reach a new gh-pages.
mkdir -p "$TMP/tpl-home" "$TMP/tpl"
printf '[url "file:///nowhere/"]\n\tinsteadOf = file://\n' >"$TMP/tpl/config"
printf '[init]\n\ttemplateDir = %s\n' "$TMP/tpl" >"$TMP/tpl-home/.gitconfig"
g init --quiet --bare "$TMP/tpl-target.git"
(
  export HOME="$TMP/tpl-home"
  REPO_URL="file://$TMP/tpl-target.git" run >/dev/null
)
checkout_of tpl-target
[ "$(cat "$TMP/out/index.html")" = new ] || fail "a hostile init.templateDir broke the first deploy"
echo "ok - init.templateDir from ~/.gitconfig is not used"

# --- No gh-pages yet: it is created, even when another branch ends in gh-pages.
g init --quiet --bare "$TMP/empty.git"
g init --quiet "$TMP/seed-empty" && echo x >"$TMP/seed-empty/x" && g -C "$TMP/seed-empty" add -A && g -C "$TMP/seed-empty" commit --quiet -m x
g -C "$TMP/seed-empty" push --quiet "$TMP/empty.git" HEAD:refs/heads/feature/gh-pages
REPO_URL="file://$TMP/empty.git" run >/dev/null
checkout_of empty
[ "$(cat "$TMP/out/index.html")" = new ] || fail "new gh-pages has the wrong site"
[ -f "$TMP/out/.nojekyll" ] || fail "new gh-pages lacks .nojekyll"
g -C "$TMP/empty.git" rev-parse --verify --quiet refs/heads/feature/gh-pages >/dev/null || fail "feature/gh-pages was touched"
echo "ok - a missing gh-pages is created (a feature/gh-pages branch does not confuse it)"

# --- An unreachable remote is an error, not an empty gh-pages.
REPO_URL="file://$TMP/does-not-exist.git" PUSH_ATTEMPTS=1 expect_refusal "unreachable remote" "Could not list the branches"

# --- A push rejected once (a preview landed first) is retried and keeps it.
new_remote race
hook="$TMP/race.git/hooks/pre-receive"
cat >"$hook" <<HOOK
#!/usr/bin/env bash
marker="$TMP/race-rejected"
if [ ! -e "\$marker" ]; then
  touch "\$marker"
  echo "rejecting the first push" >&2
  exit 1
fi
HOOK
chmod +x "$hook"
REPO_URL="file://$TMP/race.git" run >/dev/null 2>"$TMP/race.err"
grep -q "Push attempt 1 failed" "$TMP/race.err" || fail "retry warning missing: $(cat "$TMP/race.err")"
checkout_of race
[ "$(cat "$TMP/out/index.html")" = new ] || fail "retry did not deploy"
[ -f "$TMP/out/pr-preview/pr-2/assets/app.js" ] || fail "retry lost pr-preview/"
echo "ok - a rejected push is retried from a fresh clone"

rm -f "$TMP/race-rejected"
cat >"$hook" <<'HOOK'
#!/usr/bin/env bash
exit 1
HOOK
cp -R "$DIST" "$TMP/dist2" && echo newer >"$TMP/dist2/index.html"
REPO_URL="file://$TMP/race.git" SITE_DIST="$TMP/dist2" PUSH_ATTEMPTS=2 expect_refusal "push that keeps failing" "after 2 attempts"

# --- Workflow shape (.github#126).
python3 -I - "$ROOT" <<'PY'
import sys
from pathlib import Path

import yaml

root = Path(sys.argv[1])
wf = root / ".github" / "workflows"
doc = yaml.safe_load((wf / "pages-deploy-production.yml").read_text())
call = (doc.get("on") or doc.get(True))["workflow_call"]
errors = []
if call.get("secrets"):
    errors.append("pages-deploy-production.yml must take no secrets (the key comes from Key Vault)")
inputs = call.get("inputs") or {}
if "repository" in inputs:
    errors.append("no repository input: the token is always scoped to the caller repository (#92)")
if inputs.get("preview_umbrella", {}).get("default") != "pr-preview":
    errors.append("preview_umbrella must default to pr-preview")
jobs = doc["jobs"]
if list(jobs) != ["deploy"]:
    errors.append(f"expected one job 'deploy', got {list(jobs)}")
job = jobs["deploy"]
if job.get("permissions") != {"contents": "read", "id-token": "write"}:
    errors.append(f"deploy permissions must be contents: read, id-token: write; got {job.get('permissions')}")
conc = job.get("concurrency") or {}
group = str(conc.get("group", ""))
if "format('pages-publish-{0}', github.repository)" not in group:
    errors.append(f"concurrency group must be the documented pages-publish-<owner>/<repo> queue; got {group!r}")
if conc.get("cancel-in-progress") is not False:
    errors.append("concurrency cancel-in-progress must be false")
if conc.get("queue") != "max":
    errors.append("concurrency queue must be max so three or more waiting runs are not cancelled")
# .github#159: the publish step's skipped reaches the caller.
outs = call.get("outputs") or {}
if (outs.get("skipped") or {}).get("value") != "${{ jobs.deploy.outputs.skipped }}":
    errors.append("workflow output skipped must be ${{ jobs.deploy.outputs.skipped }}")
if (job.get("outputs") or {}).get("skipped") != "${{ steps.publish.outputs.skipped }}":
    errors.append("deploy job output skipped must be ${{ steps.publish.outputs.skipped }}")
if not any(s.get("id") == "publish" and "pages-publish-production.sh" in str(s.get("run", "")) and s.get("env", {}).get("DRY_RUN") != "true" for s in job["steps"]):
    errors.append("the publish step must have id: publish")
names = [s.get("name", "") for s in job["steps"]]
uses = [str(s.get("uses", "")) for s in job["steps"]]
def index(pred, what):
    for i, s in enumerate(job["steps"]):
        if pred(s):
            return i
    errors.append(f"missing step: {what}")
    return -1
check = index(lambda s: "pages-publish-production.sh" in str(s.get("run", "")) and s.get("env", {}).get("DRY_RUN") == "true", "inputs check (dry run of the publish script)")
token = index(lambda s: "actions/release-app-token" in str(s.get("uses", "")), "release-app-token")
publish = index(lambda s: "pages-publish-production.sh" in str(s.get("run", "")) and s.get("env", {}).get("DRY_RUN") != "true", "publish")
if not (0 <= check < token < publish):
    errors.append("order must be: inputs check, then token, then publish")
if token >= 0:
    w = job["steps"][token].get("with", {})
    if "private-key" in w:
        errors.append("release-app-token must get no private-key: Key Vault only")
    if w.get("repositories") != "${{ steps.event.outputs.repo_name }}":
        errors.append("release-app-token must be scoped to the caller repository by name (repositories input), never left empty (#92)")
    for key in ("app-id", "azure-client-id", "azure-tenant-id", "key-vault-name"):
        if key in w:
            errors.append(f"release-app-token gets no {key}: built in or read from App Configuration (#275)")
for s in job["steps"]:
    if "actions/checkout" in str(s.get("uses", "")) and (s.get("with") or {}).get("repository") != "${{ job.workflow_repository }}":
        errors.append("the deploy job checks out no caller code, only this repository's tooling")
# Existing callers of pages-deploy.yml keep working with the grant they give today.
old = yaml.safe_load((wf / "pages-deploy.yml").read_text())
if old["jobs"]["deploy"].get("permissions") != {"contents": "read", "actions": "read"}:
    errors.append("pages-deploy.yml permissions changed; existing @v1 callers would fail at start")
if errors:
    print("\n".join("FAIL: " + e for e in errors), file=sys.stderr)
    sys.exit(1)
print("ok - pages-deploy-production.yml shape")
PY

echo "pages-publish-production: all tests passed"
