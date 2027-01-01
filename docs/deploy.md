# Deploy

GitHub Pages deploys live under [`docs/pages.md`](pages.md)
(`pages-deploy-production.yml`; `pages-deploy.yml` is deprecated,
.github#360).

## actions/deploy-spool

Composite action that deploys an image **by digest** through the coolify-1
spool hook (`rules/deploys.md`, ADR-025 D6). One schema-2 request names
every Coolify service of the repo, so they restart together (decision 2A on
#27). `kind: db-migrate` sends a `<p>-db` migrate image instead (decision 3A
on #28). Details, request and status formats:
[`actions/deploy-spool/README.md`](../actions/deploy-spool/README.md).

Real deploys wait for the hook to accept schema 2 (engineering#26) and the
`db-migrate` kind (engineering#63). Until then only `dry_run` is exercised
(`self-test`) together with `scripts/deploy-spool.test.sh` against a fake hook.

## deploy-services.yml

Reusable `workflow_call` that is the one shared check of what a repo may
deploy (#529). Before a service repo builds and deploys, it used to run two
local jobs (`private-only` and `services`) plus `scripts/deploy-services.py`.
Those copies lived in `nest-service-template`, `tenancy-app`,
`backoffice-app` and `seeder-template`. Callers pin `@v1`. The deploy job
stays in the caller (production environment, repo-scoped runner, concurrency).

The job:

1. Refuses a public repository (`rules/deploys.md`). A public caller runs on
   `ubuntu-latest` so it fails in seconds instead of queueing for a
   self-hosted runner.
2. Checks the repository name against the deploy-spool app name rule
   (`^[a-z0-9][a-z0-9-]{0,62}$`, spool `/opt/gha-runner-<app>/deploy-spool`).
3. Reads `deploy/services.json` (or `services_file` under
   `working_directory`): a JSON object `{"services": ["api", "worker"]}`.
   Each name must match that same rule, must not be `migrate`, and must be an
   `apps/<name>/package.json` the image builds. Missing file, invalid JSON,
   an empty list, a duplicate, or a name the image does not build fails
   before any image build and names the problem.

Outputs `app` (the repository name) and `services` (comma-separated, for
example `api,worker`) in the format [`actions/deploy-spool`](../actions/deploy-spool/README.md)
takes. No secret. `contents: read` only.

`dry_run` is accepted because every workflow whose name includes `deploy`
declares it. This workflow never deploys; `dry_run` does not skip the
public-repo refusal. This repository is public, so `self-test` can only
prove that refusal; the first caller's pull request proves the success path.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `runs_on` | `""` | JSON list of runner labels. Empty: `singleton-home-1` when private, `ubuntu-latest` when public |
| `working_directory` | `.` | App directory relative to the repository root |
| `services_file` | `deploy/services.json` | Path relative to `working_directory` |
| `dry_run` | `false` | Does not skip any check |

Outputs: `app`, `services`.

### Caller (`publish.yml`)

```yaml
jobs:
  services:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/deploy-services.yml@v1

  image:
    needs: [verify, image-test, services]
    permissions:
      contents: read
      packages: write
    uses: singleton-sd/.github/.github/workflows/app-image.yml@v1

  deploy:
    needs: [services, image]
    runs-on: [self-hosted, linux, arm64, singleton-oracle, tenancy-app]
    environment: production
    concurrency:
      group: deploy-tenancy-app
      cancel-in-progress: false
    permissions: {}
    steps:
      - uses: singleton-sd/.github/actions/deploy-spool@v1
        with:
          app: ${{ needs.services.outputs.app }}
          digest: ${{ needs.image.outputs.digest }}
          services: ${{ needs.services.outputs.services }}
```

Moving the callers is a follow-up (the rollout ticket in
`singleton-sd/engineering` that #529 blocks).
