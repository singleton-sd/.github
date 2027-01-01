# Db

The `db` area holds `db-deploy-gate.yml` (#530) and `db-migrate.yml` (#28).
Pato opened it as CTO on 18 Dec 2026 (engineering ADR-011 amendment,
ADR-025 Amendment 7). Callers: `leasemate-db`, `tenancy-db`,
`tenancy-control-plane-db`, and `db-template` as the fixture.

## db-deploy-gate.yml

One shared gate before a database migration (#530). Every `<p>-db`
`deploy.yml` used to start with two long local jobs (`check` and
`ci passed`, about 130 lines of inline shell). They decide whether a
forward-only migration may reach a production database. This workflow is
those two jobs: the inline shell lives in tested scripts here.

`check` needs no token and no checkout of the caller. It skips with a
step summary in `db-template` itself (the template has no target
database), off `main`, and while `migrate_runs_on` is empty (the caller
passes `vars.DB_MIGRATE_RUNS_ON`; empty means the deploy is off). It
fails a public repo and a label list without `self-hosted` and the repo
name (`rules/deploys.md`: private `<p>-db` repos only, on their own
repo-scoped runner).

`ci passed` (`actions: read` and `contents: read`) waits for `ci.yml` on
this commit, up to 85 minutes, and fails unless it passed. A CI run
cancelled because a newer push replaced it skips this deploy (green):
that push's deploy migrates both. A rate limit or 5xx from the GitHub
API is retried until the time limit; any other 4xx fails at once.

No secret. The jobs check out this repository's scripts
(`job.workflow_repository` at `job.workflow_sha`), never the caller.
Live callers still hold the inline copy until the engineering rollout
that this issue blocks.

### Caller (`<p>-db/.github/workflows/deploy.yml`)

```yaml
jobs:
  gate:
    permissions:
      actions: read
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-deploy-gate.yml@v1
    with:
      migrate_runs_on: ${{ vars.DB_MIGRATE_RUNS_ON }}
  image:
    needs: gate
    if: ${{ needs.gate.outputs.passed == 'true' && github.ref == 'refs/heads/main' }}
    permissions:
      contents: read
      packages: write
    uses: singleton-sd/.github/.github/workflows/app-image.yml@v1
  migrate:
    needs: [gate, image]
    if: ${{ needs.gate.outputs.passed == 'true' && github.ref == 'refs/heads/main' }}
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-migrate.yml@v1
    with:
      runs_on: ${{ needs.gate.outputs.runs_on }}
      digest: ${{ needs.image.outputs.digest }}
```

Never `secrets: inherit`. Moving the callers is out of scope here.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `migrate_runs_on` | `""` | The caller's `DB_MIGRATE_RUNS_ON` variable. Empty: deploy is off, `ready` is `false`, CI is not waited for |
| `ci_workflow` | `ci.yml` | Workflow filename to wait for on this commit (push to `main`) |
| `runs_on` | `""` | Runner labels as JSON for both jobs. Empty: `[self-hosted, linux, amd64, singleton-home-1]` in a private repo, `ubuntu-latest` otherwise (.github#70) |
| `dry_run` | `false` | The gate never writes. Declared because every deploy-named workflow has `dry_run`; true and false run the same checks |

Outputs: `ready` (`true` when the deploy is on and the settings are
valid), `runs_on` (the checked JSON labels; empty when not ready) and
`passed` (`true` when CI passed on this commit). Caller permissions:
`actions: read`, `contents: read`.

`self-test.yml` covers the empty-`migrate_runs_on` path (`ready` is
`false`). `scripts/db-deploy-gate-check.test.sh` and
`scripts/db-deploy-gate-wait.test.sh` cover a bad repo or labels, a
failed CI run, a cancelled run with and without a newer push, and GitHub
API 403 rate limit, 429, 500 and 404.

## db-migrate.yml

Migrations live in the product's `<p>-db` repo and run as a deploy step
before the app deploys, never at app start (ADR-025 Amendment 3). The runner
never holds a database credential (`rules/deploys.md`):

1. The caller's `app-image.yml@v1` job builds the migrate image (linux/arm64)
   and pushes it by digest.
2. `db-migrate.yml@v1` runs on the `<p>-db` repo's own repo-scoped runner and
   sends one schema-2 request with `kind: db-migrate` through
   [`actions/deploy-spool`](../actions/deploy-spool/README.md).
3. The root hook checks the request, pulls the image by digest and runs it
   once with the `<p>_migrator` role from Key Vault. Only `migrated` passes;
   `failed` or `refused` fails the job.

Live runs wait for the hook's `db-migrate` kind (engineering#63). Until then,
use `dry_run: true`.

`app-image.yml` builds on any ref but only pushes from `main`. A live
`db-migrate` run refuses anything but a `push` to `main` before it writes a
request, so a branch run builds and checks the image and stops there. Guard
the caller's jobs with `if: github.ref == 'refs/heads/main'` to skip the
build too.

### Caller (`<p>-db/.github/workflows/deploy.yml`)

```yaml
name: deploy
on:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: db-migrate
  cancel-in-progress: false
jobs:
  image:
    permissions:
      contents: read
      packages: write
    uses: singleton-sd/.github/.github/workflows/app-image.yml@v1
    with:
      dockerfile: Dockerfile.migrate # TODO: the db-template#6 file name
  migrate:
    needs: image
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-migrate.yml@v1
    with:
      runs_on: '["self-hosted", "leasemate-db"]' # TODO: the runner label Server registers
      digest: ${{ needs.image.outputs.digest }}
```

Never `cancel-in-progress: true`: a cancelled run withdraws its request only
while the hook hasn't claimed it.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `runs_on` | required | JSON list of runner labels. Live runs need the repo's own runner (`gha-runner-<p>-db`, one per `<p>-db` repo, rules/deploys.md) |
| `digest` | `""` | Migrate image digest from `app-image.yml`. Required unless `dry_run`; on a dry run, empty becomes an all-zero placeholder |
| `app` | repo name | Spool `/opt/gha-runner-<app>/deploy-spool`; `[a-z0-9-]` |
| `timeout_seconds` | `1500` | How long to wait for `migrated` or a failure state, 1 to 1500. The default is longer than the hook's own steps can take together; if the hook is stopped at its service limit (also 1500), the run can still report a timeout. The job stops at 30 minutes |
| `dry_run` | `false` | Write the request to the runner temp dir only; any ref |

Outputs: `state` (`migrated`, `dry_run` or the failure state) and `request`
(the request JSON, dry run only).

TODO (engineering#63): the job summary will list the migrations applied, or
the failed file, once the hook's status format for `db-migrate` is fixed.

## db-template-sync.yml

Template sync for `<p>-db` copies of `singleton-sd/db-template` (D-DT-9,
engineering#162). It is the only place the third-party
`AndreasAugustin/actions-template-sync` runs, under the rules/ci.md
"Template sync" exception (amended in engineering#167).

- **check** (no token): skips with a step summary in db-template itself and
  while either App ID or private key is missing. A `dry_run` call also stops
  here. Writes the workflow ref and SHA.
- **sync** (`contents: read`, no `id-token`) runs only these steps:
  1. Check out the copy.
  2. Mint the source token: read App, `contents: read` on db-template only.
  3. Compare `.template-version` with the newest db-template `vX.Y.Z` tag.
  4. Mint the target token: write App, `contents`, `pull-requests` and
     `workflows` write on this copy only.
  5. Run the action, as the last step. It uses `-X theirs` and keeps the
     files listed in `.github/.templatesyncignore`.

  Each private key goes only to its own mint step. No install, no hooks,
  no tags.

The two App private keys live in Key Vault (the source of truth) and are
copied to repo-level secrets on each copy, as with `RELEASE_APP_PRIVATE_KEY`
(Pato, 19 Dec 2026, 8:22 AM AEDT, engineering#162). The App IDs, secret
names and Key Vault secret names are TODO until engineering#157 records them.

### Caller (`<p>-db/.github/workflows/template-sync.yml`)

```yaml
name: Template sync
on:
  workflow_dispatch:
permissions: {}
jobs:
  sync:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-template-sync.yml@v1
    with:
      source_app_id: ${{ vars.TODO_READ_APP_ID }}    # engineering#157
      target_app_id: ${{ vars.TODO_WRITE_APP_ID }}   # engineering#157
    secrets:
      source_app_private_key: ${{ secrets.TODO_READ_APP_PRIVATE_KEY }}
      target_app_private_key: ${{ secrets.TODO_WRITE_APP_PRIVATE_KEY }}
```

Never `secrets: inherit`. Before the first sync, the copy needs:
- a `template_sync` label (the target token has no `issues: write`);
- a `.template-version` file (`X.Y.Z`; `0.0.0` for a copy made before the
  first template tag);
- the write App installed on the copy.

### Inputs

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `source_app_id` | string | `""` | Read App ID. Empty skips. |
| `target_app_id` | string | `""` | Write App ID. Empty skips. |
| `dry_run` | boolean | `false` | Check only: no token, no action. |
| `runs_on` | string | `""` | Runner labels as JSON, for both jobs. A private caller on a schedule must pass it, because that event has no repository. |
| `sync_runs_on` | string | `""` | The same for the `sync` job alone, which holds the write token: pass `'["singleton-token"]'` (.github#484). Empty follows `runs_on`; if that is empty too, a private repo gets `singleton-token`, and a schedule `ubuntu-latest`. |

Secrets (both optional; a missing one skips): `source_app_private_key`,
`target_app_private_key`. Outputs: `state` (`sync`, `dry_run` or
`skipped`) and `behind` (`true` when the action ran).

`self-test.yml` covers the skip path (no credentials) and the dry-run path
(placeholder IDs and non-key strings; it stops in the check job).
`scripts/db-template-sync-check.test.sh` covers the db-template self-skip,
missing credentials and bad App IDs. A live run waits for the two Apps
(engineering#157) and the direct-push audit (db-template#51).

