# App Configuration read

Shared composite that reads **public, non-secret** build settings from the
Azure App Configuration build store into the caller's job (`GITHUB_ENV`).
Unlabeled keys load first; a label equal to the caller repository name wins.
Reserved build label `pipeline` and key-value tags are documented in
[`docs/config.md`](../../docs/config.md) (engineering ADR-010 / ADR-021).

Callers pin `@v1`. The composite runs **inside the caller's job**, so the
federated credential is on the caller repository. This repository does not
need one.

Use `--endpoint` (data plane). `--name` does an ARM lookup the GitHub identity
cannot complete.

## Caller example

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Check out repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Read App Configuration
        uses: singleton-sd/.github/actions/app-config-read@v1
```

`permissions.id-token: write` is required when `login` is true (the default)
so GitHub can mint an OIDC token.

With `login: true` the Azure session belongs to the action: it lives in the
job's temp folder, never in the runner user's `~/.azure`, and is signed out
right after the read, also when the read fails (#220). A later step that needs
Azure signs in itself. To share one session, sign in first and pass
`login: false`: the action then uses your session and leaves it alone.

## Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `endpoint` | `https://ssd-global-appcs-build-prod-ae.azconfig.io` | Data-plane URL, not a store name: exactly the build store or the prod store (`https://ssd-global-appcs-runtime-prod-ae.azconfig.io`), any other fails before the Azure sign-in. The prod store needs `app_prefix` and must give at least one public setting; `GHA_` keys do not count (#202) |
| `label` | caller repo name | Repo-specific override label |
| `key_prefixes` | `PUBLIC_,NEXT_PUBLIC_,GHA_` | Comma-separated prefixes (ADR-021). Only `PUBLIC_`, `<NAME>_PUBLIC_` and `GHA_`; any other entry, on any line, fails before the Azure sign-in (#167) |
| `app_prefix` | `""` | Opt-in ADR-031 app prefix read (#82): `<product>` or `<product>,<repo-or-service>`, no colon. Replaces the label read; `label` must be empty. See [`docs/config.md`](../../docs/config.md#app-prefix-read-opt-in) |
| `snapshot` | `""` | Opt-in (#82): snapshot name to read instead of live keys. Needs `app_prefix` |
| `client_id` | `4764ad98-0805-485d-8167-123cb7e90f63` | Entra app `ssd-appconfig-gha-oidc-prod`. Not a secret. |
| `tenant_id` | `9a0e57d7-e58e-4e8b-814d-037cd7d9015c` | Not a secret. |
| `subscription_id` | `01c0bb8b-3770-4765-979a-cb13ae7e3dd2` | Not a secret. |
| `login` | `true` | Signs in for the read only and signs out after it. Set `false` when the caller already signed in |

## Outputs

| Output | Notes |
| --- | --- |
| `count` | Number of keys written to `GITHUB_ENV` |
| `applied` | JSON object of those keys and values |

Selected keys are also exported to `$GITHUB_ENV` for later steps in the same
job. One `az appconfig kv list` runs per prefix. Key Vault references
(`application/vnd.microsoft.appconfig.keyvaultref+json`) fail the step, name
the key, and never print the value.

## Audit trail

Every selected key is written to the job summary and the job log (key, label
or `(none)`, value, etag, last-modified). Allowed only because these prefixes
are public.

Local `uses: ./actions/...` inside a composite still resolves against the
**caller** workspace. Nested login is `azure/login` (OIDC, `client-id`)
plus `scripts/azure-oidc-guard.sh` (no client secret, names-only logging).
Reusable workflows that call this composite check out this repository at
`job.workflow_sha` into `.github-workflows-src` and use
`./.github-workflows-src/actions/app-config-read`. GitHub expands
`azure/login` at job setup against the **calling workflow** lock list;
`lint-contract --write-lock` records that pin in a generated nested-pin
block.

## Same-job Pages builds

[`pages-build-app-config.yml`](../../.github/workflows/pages-build-app-config.yml)
calls this composite (callers grant `id-token: write`). `pages-build.yml`
does not: GitHub validates nested-job permissions at parse time, so adding
`id-token: write` there would break existing `contents: read` callers.
Non-empty `public_*` workflow inputs win over App Configuration. The reusable
[`config-read.yml`](../../.github/workflows/config-read.yml) wrapper exposes
`count` and `applied` as **job** outputs for a separate job.
