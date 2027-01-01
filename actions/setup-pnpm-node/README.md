# setup-pnpm-node

Shared composite action that installs **one** pnpm and Node policy:

- pnpm from the caller's `package.json` `packageManager` field
- Node from the caller's version file (`.nvmrc` by default; any format
  `actions/setup-node` reads, including `package.json`), or the default in
  [`docs/versions.md`](../../docs/versions.md) when that file is missing

There is **no `version` input** and no other way to override pnpm or Node.
A repo changes versions by editing `package.json` or its version file, never a
workflow. Nested `pnpm/action-setup` is also called with no `version:`
input. If `devEngines.packageManager` names pnpm at a different version
than `packageManager`, the action fails rather than installing the
`devEngines` version. The pnpm store cache is on by default.

## Caller example

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Check out repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set up pnpm and Node
        uses: singleton-sd/.github/actions/setup-pnpm-node@v1
```

On a reused self-hosted runner, also set `NODE_DISABLE_COMPILE_CACHE: "1"` and
`DISABLE_V8_COMPILE_CACHE: "1"` in the workflow's `env`: this action turns
Node's and Yarn 1's compile caches off for its own steps only (#453, #481).
`Set up pnpm` runs with `TMPDIR` at an empty folder in
`RUNNER_TEMP` (stop files so `pnpm self-update` does not read a leftover
`/tmp/.pnpmfile.cjs`, #474). `dest` stays the default `~/setup-pnpm` so
setup-node cache keeps using `~/.local/share/pnpm/store`.

Pin `@v1` (or an immutable `@v1.x.y`). Only this repository's `self-test.yml`
uses the local `./actions/setup-pnpm-node` path.

## Inputs

| Input | Required | Default | Notes |
| --- | --- | --- | --- |
| `working_directory` | no | `.` | Package directory relative to the repository root |
| `cache` | no | `true` | pnpm store cache through `actions/setup-node` `cache: pnpm`. When false, also sets `package-manager-cache: false` so setup-node does not auto-cache from a root npm `package.json`. Cache looks for `pnpm-lock.yaml` in `working_directory`, then parent directories up to the workspace root. When cache is on, the action creates the pnpm store directory so setup-node can save an empty cache if the job never runs `pnpm install`. |
| `node_version_file` | no | `.nvmrc` | Relative to `working_directory`, inside the workspace. `.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml` or `package.json` (`engines.node`, `volta.node`, `devEngines.runtime`; not `volta.extends`). Used when the file exists; it must name a Node version |
| `version` | do not set | empty | Forbidden. The action fails if this is set |

## Job summary

The job summary records:

- resolved pnpm version
- resolved Node version and source (the version file or the `docs/versions.md` default)
- `github.action_ref` and `github.action_path`
- `github.workflow_ref` and `github.sha`

When the caller uses a local `./` path, `github.action_ref` may be empty; the
summary then still records `github.action_path` and `github.sha`.
