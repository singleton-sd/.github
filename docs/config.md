# Config

Shared reader for **public** Azure App Configuration build settings. Callers
pin `@v1`.

| Workflow or action | Role |
| --- | --- |
| [`actions/app-config-read`](../actions/app-config-read/README.md) | Composite: OIDC login, one `az appconfig kv list` per prefix, export to `GITHUB_ENV` |
| [`config-read.yml`](../.github/workflows/config-read.yml) | Thin `workflow_call` wrapper. Job outputs: `count`, `applied` (JSON). Checks out this repo at `job.workflow_sha` into `.github-workflows-src` because `./actions/...` resolves against the caller workspace. |

Store endpoint: `https://ssd-global-appcs-build-prod-ae.azconfig.io` (data
plane, `--endpoint` + `--auth-mode login`). Do not pass `--name`.

## Labels

- Unlabeled keys are the shared default.
- A label equal to the caller repository name is the repo override.
- Load unlabeled first, then the repo label; the repo value wins.

## Changing a value

A bot or human updates a key in the build store (Azure portal or an Azure MCP
connector). Pick **unlabeled** for every caller, or the **repository-name
label** for one site.

Then trigger a rebuild on the caller:

- `workflow_dispatch` on the production Pages workflow, or
- `repository_dispatch` if the caller exposes that event.

This repository does not watch the store. There is no Event Grid subscription
here.

## Key Vault references

Selected items with content type
`application/vnd.microsoft.appconfig.keyvaultref+json` fail the step. The key
is named; the value is never printed or resolved.

## Pages build

[`pages-build.yml`](../.github/workflows/pages-build.yml) stays
`contents: read` and keeps GitHub `vars.*` behaviour. GitHub validates
nested-job permissions at parse time, so that workflow cannot request
`id-token: write` without breaking existing callers. App Configuration
builds use [`pages-build-app-config.yml`](../.github/workflows/pages-build-app-config.yml)
(`id-token: write`). Non-empty `public_*` inputs win over store values.

## Smoke record

First real caller of `pages-build-app-config.yml@v1` is public
`leasemate-marketing`. GitHub resolved
`job_workflow_ref` to
`singleton-sd/.github/.github/workflows/pages-build-app-config.yml@refs/tags/v1`.
The "Read App Configuration" step applied five public keys
(`PUBLIC_CHATWOOT_BASE_URL`, `PUBLIC_CHATWOOT_WEBSITE_TOKEN`,
`PUBLIC_LEAD_INTAKE_ENABLED`, `PUBLIC_TURNSTILE_SITE_KEY`,
`PUBLIC_UMAMI_WEBSITE_ID`). Checkout of this repository into
`.github-workflows-src` did not interfere with later steps: **Build site
with App Configuration**, **SEO metadata checks**, and **Accessibility
checks** all succeeded on the pull-request preview run of
[leasemate-marketing#19](https://github.com/singleton-sd/leasemate-marketing/pull/19)
(`https://github.com/singleton-sd/leasemate-marketing/actions/runs/46204992413`)
and on `main` after that merge, including `c6d96953e0c94842c6c55dad46710ad632d6870f`
(`https://github.com/singleton-sd/leasemate-marketing/actions/runs/46207577802`).
