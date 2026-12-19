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
| Milestone closed whose title does not start with `v<digit>` (`Visual polish`) | nothing: a planning milestone, `released=false`. A `v…` title that is malformed (`v1.2`) or not the next version still fails. |
| `workflow_dispatch` with `release_type` | that type (`major` included) |

A release is one commit `chore(release): vX.Y.Z [skip ci]` on the default
branch (the generated `CHANGELOG.md` section, and `package.json` /
`package-lock.json` unless `bump_package_json: false`), the tag `vX.Y.Z` on
it, and a GitHub Release with the same notes. The singleton-release App
pushes; it must be on the default branch ruleset bypass list. The first
release of a repository with no `vX.Y.Z` tag is `0.0.1` or `0.1.0`, never
`1.0.0`: name a milestone `v1.0.0 ...` for that.

Dependabot titles its PRs `chore(deps): …` or `build(deps): …`, so a
dependency bump alone does not release. To ship security updates in a
release, set `commit-message: { prefix: "fix" }` on that ecosystem in the
caller's `dependabot.yml`.

Agents create and close milestones; they cannot push tags or create Releases
from cloud sessions, so the workflow does it.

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
    # never holds or queues the group.
    concurrency:
      group: release-version
      cancel-in-progress: false
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/release-version.yml@v1
    with:
      release_type: ${{ inputs.release_type || '' }}
    secrets:
      RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
```

Set the repository variable `RELEASE_APP_ID` and the secret
`RELEASE_APP_PRIVATE_KEY` (copied from Key Vault). Outputs `released`,
`version` and `tag` let a later job build an image or publish at that tag.

### Safety

- semantic-release and its plugins install from `release/semantic`'s
  lockfile (`npm ci --ignore-scripts`), pinned to releases at least a week
  old, before the App token is minted. No caller dependency is installed.
- The caller's own semantic-release config (`.releaserc*`,
  `release.config.*`, a `release` key in `package.json`) fails the run.
- `npm version` runs with lifecycle scripts off; git runs with
  `core.hooksPath=/dev/null`, `core.fsmonitor=false` and `HUSKY=0`.
- The push target is always this repository, never a `package.json`
  `repository` field.
- `dry_run: true` releases into a throwaway local copy and reports the
  version; nothing is pushed and no token is minted.

## Commit types

`commitlint.yml` lints every commit a pull request adds with
[`release/commitlint/commitlint.config.mjs`](../release/commitlint/commitlint.config.mjs):
`build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`,
`style`, `test`, an optional `(scope)` and `!` for breaking. Merge commits
are ignored. CI always uses this copy, so a repository cannot loosen it.

```yaml
jobs:
  commitlint:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/commitlint.yml@v1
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
