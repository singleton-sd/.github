# Template updates

Keeps a repo that was made from `nest-service-template` or
`react-app-template` up to date with it (.github#550). Once a day the repo's
own `template-update.yml` calls
[`app-template-update.yml`](../.github/workflows/app-template-update.yml),
which merges what the template's newest release changed since the repo's last
update. A person reviews and merges the result. What the updater may do is in
the handbook: `rules/ci.md`, "Template updater" (engineering#954).

`marketing-template` has its own updater, and the `<p>-db` repos use
[`db-template-sync.yml`](db.md#db-template-syncyml).

## What a run does

| Situation | Result |
| --- | --- |
| An App ID or key is missing, or the repo is the template itself | Green, with the reason in the summary. No token is minted. |
| No newer release | Green, nothing is written. |
| Newer release, no conflict | One pull request on the branch `template-update`, with the release notes and the files to look at by hand. A later release updates it, and so does a change on the default branch that the update no longer fits. |
| That pull request has commits that people made | It is left alone. Merge it; the next run brings what came after. |
| Both sides changed the same place | No file is changed. One issue (`priority:P2`) names the files and both versions. A later run updates that issue. |
| That pull request or issue was closed without a solution | Nothing until the next release. Reopen it if that was a mistake. |
| `.template-version` holds no commit of the template, or the newest release has no `template-paths.json` | The run fails and says so, every day. Set the keys only after both are right. |
| GitHub refuses a call | The run fails with GitHub's reason. A branch that got no pull request is removed again. |
| The write App changed a branch other than `template-update` in the last 7 days | The run fails and names the change. Nothing is updated. |

It never merges a pull request, never pushes to the default branch and never
force-pushes. When its branch is left without an open pull request, it deletes
that branch and makes a new one. After a pull request that was closed without a
merge, that includes commits that people made on it: they stay readable on the
pull request, but it can't be reopened.

## How it merges

- **Base:** the 40-character commit SHA in the repo's `.template-version`.
- **Target:** the commit of the template's newest `vX.Y.Z` tag that is on its
  default branch. An update writes it to `.template-version`.
- **Merge:** only the lines that the template changed between the two. Edits
  of the repo elsewhere in the same file stay.
- **Own or product paths** count from the repo's default branch, also while an
  update pull request is open.
- **Moved files:** each path is merged on its own. A file that the repo moved is
  missing under its old path, so a change to it is a conflict there. The moved
  copy is never edited.

`template-paths.json` in the template gives each path a class. A key that ends
in `/` is a folder, and the nearest entry wins. A file without an entry is
`template`. A `template` file that the template deleted is deleted here too, and
listed. If the repo changed it, that is a conflict.

| Class | Meaning | An update |
| --- | --- | --- |
| `template` | The template's: workflows, tooling, shared libraries | merges it |
| `product` | The product's: example modules, pages, texts | leaves it and lists it |
| `shared` | Both change it, such as `package.json` or the README | leaves it and lists it; adds it once when it is new in the template, or was `template-only` |
| `generated` | Made by a command, such as a lockfile | the same |
| `template-only` | Of use in the template only, such as its release | leaves it out; removes it when it was `template` before, and lists that |
| `synced` | Written by something else, such as `.template-version` | leaves it |

A repo may have moved, split or deleted parts of the template. It names those
paths, each with the reason, in its own `template-own-paths.json`:

```json
{
  "apps/bff/": "split into apps/backoffice-bff and apps/partner-portal-bff",
  ".github/workflows/deploy.yml": "deploys two apps"
}
```

An update leaves these as they are and lists what the template changed in
them. A folder needs its slash, and `*` doesn't work. A run names the entries that
match no file. Keep the list short: a path in it gets no fixes
from the template.

## Run it by hand

In a clean checkout of the repo, with a clone of this repository beside it and
read access to the template:

```bash
node ../.github/scripts/template-update.mjs --template nest-service-template --check
```

Without `--check` it changes the working tree and commits nothing. `--to 1.2.3`
takes an older release. It exits with 2 on a conflict, and then changes nothing.
With `--markers` it takes everything that merges, and leaves conflict markers in
the files that don't.

## A conflict issue

The repo gets no update until somebody solves the named files. The release
changes more than those, and all of it must be in the same pull request: once
`.template-version` holds the new commit, no later update brings the rest.

1. Is an update pull request still open? Close it: this work replaces it. Then
   start a branch from the default branch.
2. Run the command above with `--markers`. It takes everything that merges and
   writes `.template-version`.
3. Solve each file that it names. Keep what the product needs, and take the
   template's fix. The command says what there is to solve, and where the
   template's version is:

   | It says | Do |
   | --- | --- |
   | both sides changed the same lines | Solve the conflict markers. |
   | both sides changed it; no markers | Compare with the template's version. The file still has this repo's. |
   | changed in the template, moved or deleted here | Moved: put the fix in the moved file. Deleted: nothing, if the repo doesn't need it. |
   | deleted in the template, changed here | Delete it, or keep it as the repo's own (step 4). |
   | a file here is where the template has a folder, or the other way round | Move one of them. |

4. If the repo should own a file from now on, add it with the reason to
   `template-own-paths.json`.
5. Look at the files that the command lists, run the repo's checks, and open the
   pull request with `Closes #<issue>`.

## Caller (`.github/workflows/template-update.yml`)

```yaml
name: Template update
on:
  schedule:
    - cron: "17 19 * * *"
  workflow_dispatch:
permissions: {}
jobs:
  update:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/app-template-update.yml@v1
    with:
      template: nest-service-template
      source_app_id: "6412572"
      target_app_id: "" # TODO: the write App of engineering#956
      runs_on: '["self-hosted","linux","amd64","singleton-home-1"]'
      sync_runs_on: '["singleton-token"]'
    secrets:
      source_app_private_key: ${{ secrets.TEMPLATE_SYNC_READ_APP_PRIVATE_KEY }}
      target_app_private_key: ${{ secrets.TEMPLATE_UPDATE_WRITE_APP_PRIVATE_KEY }}
```

Never `secrets: inherit`. The keys are copied from Key Vault to repo secrets.
The name of the second secret is a proposal until engineering#956 sets it up.

### Inputs

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `template` | string | required | `nest-service-template` or `react-app-template` |
| `source_app_id` | string | `""` | Read App: `contents: read` on the template. Empty skips. |
| `target_app_id` | string | `""` | Write App: `contents`, `pull-requests`, `workflows` and `issues` write on this repo. Empty skips. |
| `dry_run` | boolean | `false` | Say what a run would do. Mints read-only tokens and writes nothing. |
| `runs_on` | string | `""` | Runner labels as JSON, for both jobs. A private caller on a schedule must pass it, because that event has no repository. |
| `sync_runs_on` | string | `""` | The same for the `update` job alone, which holds the write token: pass `'["singleton-token"]'` (.github#484). |

Secrets (both optional; a missing one skips): `source_app_private_key`,
`target_app_private_key`. Outputs: `state` (`update` or `skipped`), `action`
(`none`, `create-pull`, `update-pull`, `create-issue` or `update-issue`) and
`url`.

### The jobs

- **check** has no token. It checks the inputs and decides whether to skip.
- **update** (`contents: read`, no `id-token`) checks out the repo into a
  folder of its own and reads it only through git. It mints a read-only token
  for this repo, checks what the write App pushed, mints the source token,
  compares, and mints the write token last, only when there is something to
  write. Each key goes only to its mint steps. Nothing is installed, and no
  code of the repo or the template runs.

`scripts/template-update.test.mjs` covers the merge, the pull request, the
issue and refused calls with local repos and a fake GitHub API.
`scripts/app-template-update-check.test.sh` covers the check job, and
`self-test.yml` calls the workflow without credentials. The first live run
waits for the write App (engineering#956).
