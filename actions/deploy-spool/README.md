# actions/deploy-spool

Deploys an image **by digest** through the coolify-1 spool hook
(`rules/deploys.md`, ADR-025 D6). It runs inside the caller's job on the
repo-scoped self-hosted runner, so the caller keeps `runs-on`, `environment`
and `concurrency`. The runner holds no Coolify token; the root hook deploys.

**Status:** code and tests are ready. Real deploys need the hook to accept
**schema 2** (engineering#26, Singleton Deploy and Server). `kind: db-migrate`
needs engineering#63. Pending Singleton CTO approval under the rule of two (#27).

## Request (schema 2, decision 2A on #27)

```json
{"schema":2,"kind":"deploy","repo":"singleton-sd/<app>","sha":"<40 hex>",
 "digest":"sha256:<64 hex>","services":["api","worker"],
 "request_id":"<run_id>-<attempt>-<kind>-<job>-<8 hex>","run_id":"<run_id>"}
```

- `services`: every Coolify service of the repo to restart together (`api`
  plus any of `ops`, `mcp`, `worker`, `bff`; D-ST-1). Names use `[a-z0-9-]`.
- `kind: db-migrate` (decision 3A on #28): no `services`. The hook runs the
  `<p>-db` migrate image with a migration role; only `migrated` passes.
- `request_id` names the run attempt, kind and job, plus a random suffix, so
  a migrate job and a deploy job, matrix legs, or two calls of one reusable
  workflow in a run never read each other's status.
- The request is written to a temp file in the spool, then hard-linked to
  `request.json`, which never overwrites: a pending `request.json` fails the
  step. The client keeps a private hard link to its request, so on timeout or
  cancel it takes back `request.json` only while it is still that same file,
  and the next deploy is not blocked. Another run's request is never moved.
- **The hook must claim a request by atomically renaming `request.json` away
  (for example to `processing/<request_id>.json`) before it acts on it.** A
  `request.json` still at its path is unclaimed and may be withdrawn.

## Status

The hook writes `<status_dir>/<request_id>.json` (default
`<spool_dir>/status`; **UNVERIFIED** until engineering#26 fixes the path).
`state` or `status` is read. Only `deployed` (or `migrated`) passes.
`refused`, `failed`, `rolled_back`, `rollback_failed` and `failed_stopped`
are final failures, and so is the timeout. Any other state (`queued`,
`deploying`, `pulling`, ...) means wait. A state that is not `[a-z_]+` counts
as `invalid` and fails; host text is stripped of control characters before
it reaches outputs or logs. An optional per-service map names the services that failed in the
error and the job summary:

```json
{"request_id":"42-1","state":"rolled_back",
 "services":{"api":{"ready":true},"worker":{"ready":false,"detail":"/ready 503"}}}
```

## Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `app` | required | Spool is `/opt/gha-runner-<app>/deploy-spool` |
| `digest` | required | `sha256:<64 hex>` from `app-image` |
| `services` | `""` | Required for `deploy` |
| `kind` | `deploy` | `deploy` or `db-migrate` |
| `spool_dir` | `""` | Override the spool path |
| `status_dir` | `""` | Override the status path |
| `timeout_seconds` | `900` | For `kind: db-migrate` pass `1500`, like `db-migrate.yml` does: a migration can take longer |
| `dry_run` | `false` | `true` or `false` only. Write the request to `RUNNER_TEMP` only; allowed on any ref |

Outputs: `state`, `request_file` (dry_run).

## Caller (`publish.yml`, after `app-image`)

```yaml
  deploy:
    needs: image
    runs-on: [self-hosted, linux, arm64, singleton-oracle, tenancy-app]
    environment: production
    concurrency:
      group: deploy-tenancy-app
      cancel-in-progress: false
    permissions: {}
    steps:
      - uses: singleton-sd/.github/actions/deploy-spool@v1
        with:
          app: tenancy-app
          digest: ${{ needs.image.outputs.digest }}
          services: api,worker
```

Never add a second deploy path, and never run this on `pull_request`.
