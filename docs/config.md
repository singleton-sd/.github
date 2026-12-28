# Config

Shared reader for **public / non-secret** Azure App Configuration build
settings. Callers pin `@v1`.

Normative handbook: engineering ADR-010 (stores + labels) and **ADR-021**
(Accepted: key-value tags, reserved label `pipeline`, `GHA_*` pipeline
bootstrap keys). This file is the operational copy for workflow callers.

| Workflow or action | Role |
| --- | --- |
| [`actions/app-config-read`](../actions/app-config-read/README.md) | Composite: OIDC login, one `az appconfig kv list` per prefix, export to `GITHUB_ENV` |
| [`config-read.yml`](../.github/workflows/config-read.yml) | Thin `workflow_call` wrapper. Job outputs: `count`, `applied` (JSON). Checks out this repo at `job.workflow_sha` into `.github-workflows-src` because `./actions/...` resolves against the caller workspace. |

## Stores (ADR-010)

| Store | Endpoint | Plane |
| --- | --- | --- |
| `ssd-global-appcs-build-prod-ae` | `https://ssd-global-appcs-build-prod-ae.azconfig.io` | CI / Pages builds (this action) |
| `ssd-global-appcs-runtime-prod-ae` (the prod store) | `https://ssd-global-appcs-runtime-prod-ae.azconfig.io` | Coolify / runtime; Pages builds of a site that has switched (below) |

Use `--endpoint` (data plane) + `--auth-mode login`. Do not pass `--name`.
Exactly two Free stores. No third store without a new ADR.

Default endpoint for `app-config-read` / `config-read.yml`: the **build**
store above.

## Labels (override axis)

Load **unlabeled** first, then reserved label `pipeline`, then the
repository label. Later labels **replace** earlier ones for the same key;
they do not union lists.

| Store | Label | Meaning |
| --- | --- | --- |
| build | `(none)` / `\0` | Org-wide default |
| build | `pipeline` | Reserved: org-wide GitHub Actions platform defaults (`GHA_*`) |
| build | `<github-repo-name>` | Repo override (default `app-config-read` label) |
| build | `<github-repo-name>:preview` | Preview-only build override (ADR-010) |
| runtime | `(none)` / `\0` | Shared runtime default |
| runtime | `<service-name>` | Coolify app / service override (`api-gateway`, `job-kit`, …) |

## App prefix read (opt-in)

ADR-031 (Amendment 1) moves keys to app prefixes, `<app>:<ENV_VAR_NAME>`.
`app-config-read`, `pages-build-app-config.yml` and `pages-build-app.yml`
can read that layout now, **only when asked** (.github#82, .github#202, ADR-031 plan P2 and P6, dual-mode).
The default endpoint stays the build store, and callers that do not set
the new inputs keep the label read above, byte for byte
(`scripts/app-config-golden.test.sh`). The default endpoint and the label
read stay until every caller has switched; engineering#522 plans how both
end. Until then a Pages site switches on its own, with the inputs below and
the procedure in the ADR-031 migration plan, section 10. The CI identity
cannot read the prod store yet (ADR-031 Amendment 2, engineering#456).

| Input (`app-config-read` / `pages-build-app*.yml`) | Meaning |
| --- | --- |
| `app_prefix` / `app_prefix` | `<product>` or `<product>,<repo-or-service>`, lowercase, no colon, for example `leasemate,leasemate-marketing` |
| `snapshot` / `app_config_snapshot` | Snapshot name, for example `leasemate-marketing-20261223-abc1234`. Needs `app_prefix` |
| `endpoint` / `app_config_endpoint` | The store's https address: exactly one of the two above. In the workflows, empty reads the build store |

The action checks the store on every route (`pages-build-app*.yml`,
`config-read.yml` and direct callers; .github#186, .github#202):

- Before the Azure sign-in, it refuses any other address, and the prod store
  (`ssd-global-appcs-runtime-prod-ae`) without `app_prefix`: a label read
  finds no build keys there and does not fail. `config-read.yml` has no
  `app_prefix` input, so it reads the build store only.
- A prod store read that gives no public setting fails too. A missing single
  key is found by the compare step of the switch procedure, not here.
- `GHA_` keys do not count as public settings, so a job that reads only
  `GHA_` keys cannot use the prod store. It gets the value as an input.

With `app_prefix`:

- One `az appconfig kv list --key "<prefix>:*" --label "\0"` per prefix
  (unlabeled keys only; variant labels are not read yet). With a snapshot,
  one `az appconfig kv list --snapshot <name>` instead: az takes no key or
  label filter on a snapshot, so the action keeps the unlabeled keys of the
  app prefixes and skips the rest.
- The prefix is stripped. The second prefix replaces the first for the same
  name (product, then repo or service).
- Only names that start with `key_prefixes` (`PUBLIC_`, `NEXT_PUBLIC_`,
  `GHA_` by default) are exported. Other keys under the prefix (internal
  settings, Key Vault references for secrets) are skipped and never printed;
  the log gives only their count.
- A selected key that is a Key Vault reference still fails the step.
- At least one app prefix must hold an unlabeled key, in the store or the
  snapshot, or the step fails: that catches a typo or the wrong snapshot.
  A prefix with no key gives a warning (check it for a typo), because one
  of the two may be empty: existing keys stay under the product prefix
  (ADR-031 Amendment 1), and a new service may use only its own.
- The listed keys go to a private temporary folder that is removed when
  the list ends, so keys that are not public do not stay on the runner.
- The job summary and log name the full key (`leasemate:PUBLIC_SITE_NAME`),
  the store and the snapshot (or "live keys").
- `label` (composite) must be empty; `label` and `app_prefix` together fail.
- `platform:` keys (org-wide `GHA_*`) are not read: ADR-031 Amendment 1
  loads only `<product>:*` then `<repo-or-service>:*`, and the label read's
  `pipeline` layer has no counterpart. A caller that opts in passes a
  `platform:` value it needs as an input (as `pages-deploy-app.yml` takes
  the Cloudflare account id, ADR-031 Amendment 2), or the value is copied
  under its own prefix (ADR-031 §3).

## Tags (metadata axis, ADR-021)

Every key-value should carry these six tags. Tags are **not** overrides.

| Tag | Allowed values / meaning | Example |
| --- | --- | --- |
| `owner` | Workload or team | `owner=leasemate` |
| `usecase` | `U1`…`U9` or `runtime` | `usecase=U1` |
| `plane` | `build` \| `runtime` | `plane=build` |
| `sensitivity` | `public` \| `internal` (never secrets here) | `sensitivity=public` |
| `consumers` | Comma-separated readers | `consumers=gha` |
| `lifecycle` | `active` \| `deprecated` \| `pilot` | `lifecycle=active` |

## Key prefixes

| Prefix | Store | Notes |
| --- | --- | --- |
| `PUBLIC_`, `NEXT_PUBLIC_` | build; prod store for a switched site | Public site settings. Default `app-config-read` prefixes today. |
| `GHA_` | build; prod store for a switched site, but only in a read that also gives public settings (above) | Non-secret pipeline bootstrap (ADR-021). Included in `app-config-read` / `config-read.yml` / `pages-build-app-config.yml` defaults. Callers that need `GHA_PAGES_BASE_URL` (leasemate-marketing's `preview.yml`, until .github#301) read it in their own job with `id-token: write`; do not put OIDC on a reusable deploy job (keeps the `@v1` permission contract). No shared workflow reads it: `pages-deploy.yml`'s `pages_base_url` input is retired with its preview mode (.github#277, .github#360). |
| Runtime keys | runtime | e.g. `CORS_ALLOWED_ORIGINS`, service env names — read by deploy/runtime, not `app-config-read` |

`app-config-read` (and so `config-read.yml` and both `pages-build-app*.yml`
workflows) reads only `PUBLIC_`, `<NAME>_PUBLIC_` and `GHA_` prefixes. Its
first step refuses any other `key_prefixes` entry, on any line, before the
Azure sign-in (.github#167, the same rule as .github#161).

With `login: true` the action signs in for the read only: its Azure session
is in the job's temp folder and is signed out right after the read, on every
route (.github#220). A later step that needs Azure signs in itself.

### `GHA_*` catalog

| Key | Purpose |
| --- | --- |
| `GHA_USECASE` | Pipeline use case (`U1`…`U9`) |
| `GHA_IMAGE` | `ghcr.io/singleton-sd/<name>` |
| `GHA_PLATFORMS` | e.g. `linux/arm64` |
| `GHA_SPOOL_DIR` | Host deploy spool directory |
| `GHA_STATUS_DIR` | Host deploy status directory |
| `GHA_RUNNER_LABELS` | Self-hosted runner labels |
| `GHA_PAGES_BASE_URL` | Production Pages base URL |
| `GHA_NPM_REGISTRY` | `npmjs` or `gh` |

Defaults: unlabeled and/or label `pipeline`. Per-repo overrides: repository-name
label.

## Key Vault (not App Configuration)

Secrets stay in Key Vault (ADR-007 / ADR-012):

- Cross-cutting: `ssd-global-kv-prod-ae`
- Per app: `ssd-<workload>-kv-prod-ae`

Selected App Configuration items with content type
`application/vnd.microsoft.appconfig.keyvaultref+json` **fail** the
`app-config-read` step. The key is named; the value is never printed or
resolved. CI secrets use `actions/azure-oidc-login` with an explicit name map
instead.

## Changing a value

This is for callers that read the build store. A site that has switched to
the prod store changes its values there and reads them from a new snapshot
(ADR-031 migration plan, section 10). While a site switches, its values are
frozen: look for an open switch issue in its repo first.

A bot or human updates a key in the build store (box `az` with the shared
identity per ADR-010 / ADR-012 Amendment 1). Pick **unlabeled** or
**`pipeline`** for every caller, or the **repository-name label** for one
repo. Set the six tags on create/update.

Then trigger a rebuild on the caller:

- `workflow_dispatch` on the production Pages workflow, or
- `repository_dispatch` if the caller exposes that event.

This repository does not watch the store. There is no Event Grid subscription
here.

## Pilot

**`leasemate-marketing`** (ADR-010 and ADR-021 pilot): already reads the build
store through `pages-build-app-config.yml@v1`. Pilot work is to **tag** its
existing `PUBLIC_*` keys (`owner=leasemate`, `usecase=U1`, `plane=build`,
`sensitivity=public`, `consumers=gha`, `lifecycle=active`). No workflow change
required for the tag pilot.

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
