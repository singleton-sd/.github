# Release

This repository's own tags are cut by `self-release`. See
[`docs/versioning.md`](versioning.md) and [`docs/self.md`](self.md).

## release-version.yml

Shared release for templates, libs and SDKs (.github#101; Pato, 20 Dec 2026
AEDT). It runs semantic-release on every merge to the default branch.

| Signal | Release |
| --- | --- |
| `fix:` / `perf:` commit | patch |
| `feat:` commit | minor |
| `docs:`, `chore:`, `ci:`, `test:`, `refactor:`, `style:`, `build:` only | none |
| `feat!:` or a `BREAKING CHANGE:` footer | **fails the run**, unless a milestone or `release_type: major` asks for the major |
| Milestone `vX.Y.Z ...` closed | exactly `X.Y.Z`; it must be the next patch, minor or major after the latest tag, or the run fails. Re-closing a released milestone does nothing. |
| Milestone closed whose title does not start with `v<digit>` (`Visual polish`) | nothing: a planning milestone, `released=false`. A `v…` title that is malformed (`v1.2`) or not the next version still fails. Don't start a planning title with `V<digit>` or whitespace: the documented caller's group would queue it (or run a release outside the queue), and the run warns (.github#328, .github#307). |
| `workflow_dispatch` with `release_type` | that type (`major` included) |

A release is one commit `chore(release): vX.Y.Z [skip ci]` on the default
branch (the generated `CHANGELOG.md` section, and `package.json` /
`package-lock.json` unless `bump_package_json: false`), the tag `vX.Y.Z` on
it, and a GitHub Release with the same notes. The singleton-release App
pushes; it must be on the default branch ruleset bypass list. The first
release of a repository with no `vX.Y.Z` tag is `0.0.1` or `0.1.0`, never
`1.0.0`: name a milestone `v1.0.0 ...` for that. Its notes heading links to the
commit list of the new tag (`commits/v0.1.0`), since there is no earlier tag
to compare with (.github#268). A repository that released
before with bare `X.Y.Z` tags (release-it) continues from the highest one
on the branch instead ([assets.md](assets.md#moving-a-repo-that-released-with-bare-xyz-tags)).

Dependabot titles its PRs `chore(deps): …` or `build(deps): …`, so a
dependency bump alone does not release. To ship security updates in a
release, set `commit-message: { prefix: "fix" }` on that ecosystem in the
caller's `dependabot.yml`.

Agents create and close milestones; they cannot push tags or create Releases
from cloud sessions, so the workflow does it.

### Backing out a breaking change

A merged breaking commit (`feat!:`, `<type>(<scope>)!:` or a
`BREAKING CHANGE:` footer) makes every later run fail with
`EMAJORNOTFORCED` until a major is asked for. To back it out instead, the
default branch needs a revert commit that matches the breaking commit **on
both** (.github#268):

- header exactly `Revert "<the breaking commit's header>"`, and
- body line `This reverts commit <its full 40-character SHA, as it is on the
  default branch>.`

The conventionalcommits parser reads the header and SHA from the revert
(its pattern takes a SHA of any length), and `conventional-commits-filter`
drops the reverted commit only when both equal that commit's exactly
(`isMatch` trims, then compares). Either one off, a short SHA included, and nothing is dropped. It
also reads a typed `revert: <the breaking commit's header>` with that body
line, but lint only warns on that form (see [Commit types](#commit-types)),
and a squash breaks it too (.github#351), so keep git's.

```bash
# On an up-to-date default branch, find the breaking commit (all three
# forms) since the last release tag, or in all history before the first
# release. Callers keep tag_prefix v; with another prefix, match that
# instead of v:
# --exclude skips a hand-pushed prerelease tag (v2.0.0-rc.1), which
# semantic-release does not count as a release either.
range="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude 'v*-*' 2>/dev/null)..HEAD" || range=HEAD
git log --format='%H %s' -E --grep='^[a-z]+(\(.*\))?!:' --grep='BREAKING[ -]CHANGE:' "${range}"
git revert <sha>   # keep git's message: Revert "<header>" + This reverts commit <sha>.
```

Land it as a one-commit pull request with **Rebase and merge** or **Create
a merge commit**, so the commit reaches the default branch unchanged. A
**squash merge** appends ` (#N)` to the title, so the header no longer
matches and the release stays blocked, unless the merger edits the squash
commit back to git's message (below). commitlint fails such a PR at PR
time while its caller keeps `squash_merge` true (the default), because it
may be squashed, and the check stays red whichever button is used
(.github#314). A repo that lands PRs with merge commits or rebases sets
`squash_merge: false` and turns squash merging off; then the revert PR
passes. A repo that keeps squash merging has no green path whose squash
still cancels: a typed `revert:` commit with the SHA line and a `revert:`
title on a multi-commit PR fail the same way. A revert commit plus an extra
commit, in a PR titled for example `fix: undo x`, passes every check.
Landed with a merge commit or **Rebase and merge** (where the repo allows
them), the revert still cancels. Squashed, it lands in the body list
(`* Revert "…"`), where it cancels nothing (.github#351). A repo admin, or
anyone with bypass rights, merges past the red check: with a merge commit
or **Rebase and merge** where enabled, or else a squash merge after editing
the commit in the merge dialog back to the revert commit's own message,
copied unchanged: delete ` (#N)` from the title, and replace the body with
that commit's body (it starts `This reverts commit <full sha>`, with
nothing above it). Do not retype
the header or edit out the `This reverts commit` line.

GitHub's **Revert** button writes the same git message, so its commit works
when the breaking pull request was squash-merged (its squash commit is the
breaking commit) and the revert pull request is landed as above. It does
not work when the breaking pull request was merged with a merge commit: the
button reverts the merge commit (`This reverts commit <merge sha>,
reversing changes made to …`), which does not name the breaking commit.
Then run `git revert <breaking sha>` yourself instead. When the breaking
pull request was rebase-merged, its commits landed with new SHAs: check
that the button's commit has the breaking commit's header and its SHA on
the default branch, and if not, run `git revert <breaking sha>` yourself.

Once the major is tagged, the breaking commit is behind the tag: a revert
of it ships as a patch on that major (2.0.0, then 2.0.1); it does not take
the major back.

Tested in `release/semantic/test/release.test.mjs`: a kept git message
releases, and so do a typed `revert: <header>` with the full SHA and a
revert PR with an extra commit landed with a merge commit; a
squash-titled revert, a retyped header, a 12-character SHA and a reverted
merge commit still fail; a revert after the major is a patch.

### Caller

```yaml
name: Release
on:
  push:
    branches: [main]
  milestone:
    types: [closed]
  workflow_dispatch:
    inputs:
      release_type:
        description: "Force patch, minor or major (auto: commit types decide)"
        type: choice
        options: [auto, patch, minor, major]
        default: auto
permissions: {}
jobs:
  release:
    # Templates only: copies made from the template never release.
    if: github.repository == 'singleton-sd/react-app-template'
    # On the job, not the workflow: a run skipped by the `if` above then
    # never holds or queues the group. A closed planning milestone (title
    # not v<digit>) gets a group of its own: GitHub keeps only the newest
    # waiting run in a group, so its no-op run could otherwise replace a
    # waiting push run (.github#303). The same group as assets.md's caller:
    # see "One Release workflow per repository" below (.github#302). A
    # title with a leading space stays in the queue (release-version trims
    # it); other leading whitespace (a tab) can't be tested here, so start
    # release titles with v<digit> (release-version warns, .github#307).
    concurrency:
      group: >-
        ${{ github.event_name == 'milestone'
        && !(startsWith(github.event.milestone.title, ' ')
        || startsWith(github.event.milestone.title, 'v0') || startsWith(github.event.milestone.title, 'v1')
        || startsWith(github.event.milestone.title, 'v2') || startsWith(github.event.milestone.title, 'v3')
        || startsWith(github.event.milestone.title, 'v4') || startsWith(github.event.milestone.title, 'v5')
        || startsWith(github.event.milestone.title, 'v6') || startsWith(github.event.milestone.title, 'v7')
        || startsWith(github.event.milestone.title, 'v8') || startsWith(github.event.milestone.title, 'v9'))
        && format('release-noop-{0}', github.run_id)
        || format('release-version-{0}', github.ref) }}
      cancel-in-progress: false
    permissions:
      contents: read
      id-token: write # the push job's Key Vault read (.github#110)
    uses: singleton-sd/.github/.github/workflows/release-version.yml@v1
    with:
      release_type: ${{ inputs.release_type || '' }}
```

### One Release workflow per repository

A repository releases from one Release workflow (.github#302). This
covers release-version callers; a lib-publish repository releases all its
packages in one lib-publish run, with its own group ([lib.md](lib.md)). Both
documented callers, this one and [assets.md](assets.md#caller)'s, use the
same group, `release-version-<ref>` (plus the planning-milestone rule), so
a second Release workflow would at least queue rather than race to push
`main`. It would still replace the other's waiting run: GitHub keeps only
the newest waiting run in a group and cancels the older one. A cancelled
push run's release waits for the next merge; a cancelled milestone or
manual run is dropped and must be started again (re-close the milestone or
start a new manual run).

These callers release one package per repository. A second package isn't
supported yet. With `source_sha` (assets.md), its release would see the
first package's release commit as a moved tip (below, .github#217). Either
way, each package's version would count every commit in the repository, a
closed `vX.Y.Z` milestone would apply to both, and a job-level group would
let the next run replace the second job while it waits. No caller
repository has two packages today; see .github#372 before adding one.

The group used to be a plain `release-version` here. A caller still using
it doesn't share a queue with the new name, so change the group only while
no Release run is queued or in progress, and change every copy in the
repository at once.

No repository variable is needed for releases: the repository needs only
its `main`-only federated credential on the release app (below), and the App
key comes from Key Vault. Only a repository still calling the deprecated
`pages-deploy.yml` (.github#360, removed in .github#283) needs
`RELEASE_APP_ID` and the repository secret; none does (checked in
.github#360).
`lib-publish.yml`'s Storybook deploy reads no variable (.github#173). `id-token: write` is
required even though only the push job uses it: GitHub checks a reusable
workflow's job permissions against the caller's grant when the run starts,
so a caller without it fails before any job runs. Outputs `released`,
`version` and `tag` let a later job build an image or publish at that tag.

To tag only a commit that builds, run the build first in a job that
`release` needs and pass the commit it built as `source_sha` (asset repos:
[assets.md](assets.md#caller), .github#196). Then move the `concurrency`
group from the `release` job to the workflow, scoped to the ref
(`release-version-${{ github.ref }}`), as that caller does: on the job, a
build that finishes later can cancel the tip's waiting release. Delete the
job's `concurrency` when you do: the same group on the workflow and on a
job is a deadlock, and GitHub cancels every run. Copy that
caller's group expression as is: it gives a closed planning milestone (title
not `v<digit>`) a group of its own, so that no-op run can't cancel a
waiting release run or be cancelled by one (.github#219). It reads
`github.event.milestone.title`; a caller that passes its own
`milestone_title` builds the group from that same value. The run then releases only when
the default branch tip is still that commit, or that commit followed only by
this package's own release commits: tagged `chore(release)` commits
committed by the singleton-release App, with this run's `tag_prefix`, that
change only this `working_directory`'s `CHANGELOG.md` and version fields
(.github#217). A release-looking commit from anyone else, or another
package's release in the same repository (another `tag_prefix` or
directory; in a workspace its version bump can change how this package's
dependencies resolve), counts as a moved tip: one reason a second package isn't
supported yet (see "One Release workflow per repository" above, .github#372). The committer check keeps out pull request merges
(GitHub commits those); it is not proof of origin against someone with push
access who sets the committer by hand. Otherwise a push run releases
nothing (`released=false`, with a warning) and the next run on the branch
releases it; a milestone or `release_type` run fails, so the forced release
is started again (re-close the milestone or a new manual run; a re-run keeps
the old commit) rather than dropped. Re-closing a milestone whose version is
already tagged stays a no-op, as it is when the tip has not moved (.github#215).

### Safety

- Two jobs (.github#110). `plan` (`contents: read`, no App token, no
  `id-token`) runs semantic-release into a throwaway local copy of the
  checkout and hands the release commit and tag to `push` as a git bundle
  plus the notes. `push` is the only job with `id-token: write`; it installs
  nothing and runs no npm or caller code (git, Node's standard library and
  [`scripts/release-version-push.mjs`](../scripts/release-version-push.mjs)).
  It checks the bundle first: exactly the branch and tag refs, one commit
  whose only parent is the planned source, the `chore(release): <tag> [skip ci]`
  message, a lightweight tag on it, and only `CHANGELOG.md`, the
  `package.json` version and lockfile version fields changed. Then it mints
  the App token, pushes the commit and tag atomically (refusing if the
  branch moved since the plan or the tag already exists elsewhere; a re-run
  whose push landed skips it) and creates the GitHub Release.
- semantic-release and its plugins install from `release/semantic`'s
  lockfile (`npm ci --ignore-scripts`), pinned to releases at least a week
  old. No caller dependency is installed. `@semantic-release/npm` is replaced
  by [`npm-plugin`](../release/semantic/npm-plugin/index.mjs) (#472): the
  original brings a whole npm whose bundled packages cannot be updated, and
  only its `npm version` step was used.
- The caller's own semantic-release config (`.releaserc*`,
  `release.config.*`, a `release` key in `package.json`) fails the run.
- `npm version` runs with lifecycle scripts off; git runs with
  `core.hooksPath=/dev/null`, `core.fsmonitor=false` and `HUSKY=0`.
- The push target is always this repository, never a `package.json`
  `repository` field.
- `dry_run: true` runs only `plan`: it reports the version and uploads the
  bundle; nothing is pushed and no token is minted. `self-test` runs the
  push job's checks on that bundle.

## The App key: Key Vault over main-only OIDC (.github#110)

The singleton-release App is a bypass actor on `main`, so its private key
must not be readable from any branch but `main`. A repository secret is
readable from every pushed branch, so the key moves to Key Vault
(`ssd-devtools-kv-prod-ae`, secret `github-singleton-release-app-private-key`).
Only the Entra app `ssd-gha-release-oidc` can read it, and that app's federated
credentials accept one subject per repository,
`repo:singleton-sd@275041854/<repo>@<repo id>:ref:refs/heads/main`, and
nothing else (one per releasing repository, no wildcards; listed on
.github#110). GitHub's
`use_immutable_subject` is on for these repositories, so the OIDC `sub` names
the owner and repository by numeric ID as well as by name. A renamed
repository (new name) or one deleted and re-created (new ID) no longer
matches its credential.
A new releasing repository needs its own credential with its repository ID
(`gh api repos/singleton-sd/<repo> --jq .id`).

[`actions/release-app-token`](../actions/release-app-token/action.yml) mints
the App token:

- By default it logs in over GitHub OIDC as `ssd-gha-release-oidc` (client
  and tenant IDs built in; a non-empty `azure-client-id` or `azure-tenant-id`
  input wins). In that session it reads `platform:GHA_RELEASE_APP_ID` and
  `platform:GHA_RELEASE_KEY_VAULT_NAME` (unlabeled) from the prod store
  `https://ssd-global-appcs-runtime-prod-ae.azconfig.io` in one list call
  (.github#275), then the key from that vault as a step output (never
  `GITHUB_ENV`), logs out of Azure, then mints the token. A passed
  `private-key` is ignored.
- A missing value, a Key Vault reference, two unlabeled items, an App ID
  that is not `^[1-9][0-9]{0,9}$` or a vault name outside the Azure rule or
  `ssd-<name>-kv-prod-ae` fails the run. The error names the key and the
  rule, never the value. There is no fallback to variables.
- `app-id` and `key-vault-name` are deprecated: on this path they are
  ignored with a warning that names the input.
- With no Azure input set, a passed `private-key` and `app-id`, it uses them
  and warns (transition fallback for direct callers).
- The job summary names the key source (`oidc` or `repo-secret`) and, on
  `oidc`, the config source and key names, never a value.

The release identity reads the store with **App Configuration Data
Reader** on that one store; the role and both keys come from
engineering#578.

```yaml
permissions:
  contents: read
  id-token: write # Key Vault read over OIDC
steps:
  - id: app-token
    uses: singleton-sd/.github/actions/release-app-token@v1
```

Rollout (Pato, 20 Dec 2026, two PRs): `self-release` read Key Vault first
(PR 1). In PR 2, `release-version.yml` (push job) and `lib-publish.yml` (tag
job) mint with `actions/release-app-token` too, so their callers grant
`id-token: write`. Since .github#275 the shared workflows pass no variable
and no `private-key` (their `RELEASE_APP_PRIVATE_KEY` secret is accepted and
ignored); the action's `private-key` input stays for direct callers until
every releasing repository reads Key Vault.
`pages-deploy.yml` keeps the repository secret on `@v1`: moving it to Key
Vault would need `id-token: write` from every caller. It is deprecated
(.github#360) with no caller, and goes in the next major
(.github#283). Production deploys use
[`pages-deploy-production.yml`](../.github/workflows/pages-deploy-production.yml)
instead (.github#126): Key Vault only, no repository secret
([pages.md](pages.md#production-deploys-pages-deploy-productionyml)).
[`scripts/check-release-app-token-policy.sh`](../scripts/check-release-app-token-policy.sh)
(`self-ci`) keeps it that way: only `actions/release-app-token` mints the
token, the key reaches nothing but its `private-key` input, no step passes
it `app-id`, `key-vault-name` or the retired `RELEASE_APP_ID`,
`AZURE_RELEASE_*` and `AZURE_TENANT_ID` variables (.github#275), and in the
release workflows only the token job holds `id-token: write`. The one other
job allowed it is `lib-publish.yml`'s optional `storybook-deploy`
(.github#125, .github#173, [lib.md](lib.md#storybook-on-cloudflare-pages-github125)):
it must be exactly a call to `./.github/workflows/pages-deploy-app.yml`, the
one job allowed to read the Cloudflare Pages token (`rules/ci.md`), with
`contents: read` and `id-token: write`, no `secrets:` and no steps of its own.
`self-test`'s `release-oidc-subject` job checks, on pushes to `main` and on
same-repository pull requests, that `main` is accepted and a pull_request
subject is refused (`AADSTS70021x`).

## Commit types

`commitlint.yml` lints every commit a pull request adds with
[`release/commitlint/commitlint.config.mjs`](../release/commitlint/commitlint.config.mjs):
`build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`,
`style`, `test`, an optional `(scope)` and `!` for breaking. Merge commits
are ignored. CI always uses this copy, so a repository cannot loosen it.

A `Revert …` commit passes only in git's own form: the header
`Revert "<header>"` with nothing after the closing quote, and the line
`This reverts commit <full 40-character sha>.` (.github#259).
`release-version.yml`'s analyzer drops a reverted commit only when a revert
names both its header and its full SHA exactly. Git's form passes lint. A
typed `revert: <header>` with that line (quoted or not, the line in any
case) also cancels, but lint only warns on it. The analyzer's pattern also
reads `Revert <header>` without quotes and `Revert:`, which lint fails, and
a short SHA, which never matches. So a revert of an unreleased commit releases nothing (both drop
out), and a revert of a released commit releases a patch. A revert with a
short SHA, with ` (#N)` after the quote (a squash merge adds it), with the
line removed, or written by hand as `revert crash fix`, fails: it would
cancel nothing. So does text between the header and that line, and
`revert(scope):` or `revert!:` with that line. To back out a commit that is
already on the default branch, keep git's message and land the revert with
a merge commit or **Rebase and merge**, not a squash. If the reverted commit
is in the same pull request, use a merge commit: a rebase rewrites its SHA,
and the revert would name the old one. See
[Backing out a breaking change](#backing-out-a-breaking-change) (.github#268).

Two forms pass with a warning:

- a revert of a merge commit (`This reverts commit <sha>, reversing
  changes made to <sha>.`, what GitHub's Revert button writes for a PR
  landed with a merge commit). It cancels none of the commits the merge
  brought in, so they still count for the next release; `git revert` each
  of them to back them out (Pato, 27 Dec 2026, on .github#259).
- a typed `revert: …` commit with a `This reverts commit` line. It cancels
  the reverted commit only if the header after `revert: ` is that commit's
  header exactly, which lint cannot check. While `squash_merge` is true, a
  one-commit PR with such a commit fails at PR time, as does a multi-commit
  PR titled `revert…:`: a squash adds ` (#N)` and the revert cancels
  nothing (.github#351). A `revert: …` commit without that line passes and
  releases nothing.

Lint checks the revert's form, not that it names the right commit. git
builds `Revert "<…>"` from the reverted commit's whole first paragraph, so
a commit with no blank line after its header (a `body-leading-blank`
warning) gets a revert that passes lint but cancels nothing.

On `pull_request` and `pull_request_target` events it also lints the pull
request title (.github#192). A squash merge (with
`squash_merge_commit_title: COMMIT_OR_PR_TITLE`, as leasemate-assets has)
lands a multi-commit PR on the default branch under its title, and
`release-version.yml` picks the release from that line, so a title such as
`Update lockup` would release nothing. Retitle the PR as
`type(scope): summary`, for example `fix: update lockup`. The title must be
one line. The check reads the type, not intent: a `!` in the title still
asks for a major. Events with no pull request (`push`, `merge_group`,
`workflow_dispatch`) skip the title check.

Titles use the same rules, in
[`commitlint.title.config.mjs`](../release/commitlint/commitlint.title.config.mjs),
with two differences:

- commitlint's default ignores are off, so `Merge branch …`,
  `Merge pull request …`, `Reapply "…"` and `fixup! …` titles fail. A
  one-commit PR titled `Revert "…"` (GitHub's Revert button) is not linted:
  a one-commit PR lands under its commit, not its title, and the commit
  lint checks that commit. Land it with a merge commit or **Rebase and
  merge**: a squash adds ` (#N)` to its header, which then cancels nothing
  unless the merger edits it back (see
  [Backing out a breaking change](#backing-out-a-breaking-change)). So with `squash_merge` true (the default) such a PR fails at PR time
  (.github#314); with `false` it passes. With more than one commit the
  title lands instead, without git's revert line, so it must have a type;
  to cancel a commit, revert it in a one-commit PR as above.
- The 100-character header limit (in UTF-16 units, as commitlint counts)
  applies only to a PR with more than one commit, less the ` (#N)` a squash
  merge adds. A one-commit PR lands under its commit header, and Dependabot
  shortens that header but not its PR title. For a one-commit PR the check
  holds the commit header to 100 less ` (#N)` instead (.github#257), so a
  96–100 character header fails on the PR, not in the push lint on main.
  Both checks assume squash merges with `COMMIT_OR_PR_TITLE`, since
  nothing at PR time says which merge button will be used. Git's revert
  forms are the exception: a one-commit revert PR fails when `squash_merge`
  is true and passes when it is false; land it as
  [Backing out a breaking change](#backing-out-a-breaking-change) says
  (.github#314).
  A PR landed with a merge commit or a rebase keeps its header as written,
  so for it they are stricter than needed. A caller whose repo lands every
  PR that way sets `squash_merge: false` (.github#315): the one-commit
  squash-header check is skipped, and a multi-commit PR's title gets the
  full 100 characters. The default, `true`, keeps both allowances. The
  repo's own `allow_squash_merge` setting can't stand in for the input: the
  job's read-only token sees it neither in the event nor from the REST API
  (checked on .github#339). Singleton SD repos land PRs with merge commits
  only, so callers set `false`; this repo's self-test does. Setting it is
  only safe once **Allow squash merging** is off in the repo's settings:
  nothing checks that, and a squash merge of a 96–100 character header
  then fails the push lint on main.

The check reads the title from the event, so a re-run after a retitle still
sees the old title (reading it live would need `pull-requests: read`, which
callers do not grant). Add `edited` to the caller's `pull_request` types so
a retitle runs the check again, or push a commit. `edited` also fires on a
body edit, so keep commitlint in a workflow file of its own:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

jobs:
  commitlint:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/commitlint.yml@v1
    with:
      # Merge commits only (squash merging off in the repo settings);
      # leave out if the repo squashes.
      squash_merge: false
```

For feedback before push, callers add the same rules locally:

```bash
pnpm add -D @commitlint/cli@21.3.0 @commitlint/config-conventional@21.3.0 husky
npm pkg set scripts.prepare=husky   # installs the hooks on pnpm install
cp <this repo>/release/commitlint/commitlint.config.mjs commitlint.config.mjs
mkdir -p .husky
echo 'pnpm exec commitlint --edit "$1"' > .husky/commit-msg
```

The hook can be skipped (`--no-verify`); the CI check cannot.
