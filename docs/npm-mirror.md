# npm mirror to GitHub Packages

Public `@singleton-sd` libraries publish to npmjs from their own release
workflow (Trusted Publishing, provenance). App frontends map `@singleton-sd`
to `npm.pkg.github.com` (one registry per scope), so they can only install
what is on GitHub Packages. `npm-mirror-github-packages.yml` copies each
npmjs release there, byte for byte (.github#281; Pato, 27 Dec 2026: "public
to both if possible"). Private libraries don't need it: they publish to
GitHub Packages only (`lib-publish.yml`, D-ST-3).

## Caller

Add a job after the npm publish job of the release workflow:

```yaml
  mirror-github-packages:
    needs: publish
    permissions:
      contents: read
      packages: write # publish to npm.pkg.github.com with GITHUB_TOKEN
    uses: singleton-sd/.github/.github/workflows/npm-mirror-github-packages.yml@v1
    with:
      packages: "@singleton-sd/<name>"
      version: ${{ needs.publish.outputs.version }} # the version just published
```

Pass the version the release published. npmjs's CDN caches package data
for up to 5 minutes, so a version just published can look missing: the
lookup is retried for about 6 minutes, then fails. An empty `version`
mirrors npmjs's `latest` and is for backfill only: right after a release it
can't tell a stale `latest` from the new one.

| Input | Default | What |
| --- | --- | --- |
| `packages` | required | package names, separated by spaces, commas or newlines |
| `version` | `""` | `X.Y.Z` to mirror for every package (pass it); empty: each package's npmjs `latest`, for backfill |
| `runs_on` | `""` | runner labels; empty: `ubuntu-latest` for public repos, `[self-hosted, linux, amd64, singleton-home-1]` for private ones |
| `dry_run` | `false` | download and check from npmjs only; GitHub Packages is not contacted, nothing published |

Output `published`: `name@version` of each package the run published.

## What it does

- One job, `contents: read` and `packages: write`, no `id-token`. Runs of
  one repo wait in a queue (`queue: max`), so back-to-back releases are all
  mirrored. It checks
  out only this repository's scripts and installs nothing.
- Per package: `npm pack name@version` from npmjs, whose sha512 must equal
  npmjs's `dist.integrity`; then `scripts/lib-publish-verify.mjs` (an
  `@singleton-sd/` name, the version, no `publishConfig` pointing anywhere
  but GitHub Packages).
- Already on GitHub Packages with the same integrity: skipped, so a re-run
  is safe. With other contents: fails; release a new version.
- A version older than GitHub Packages' `latest` goes out under the
  `backport` dist-tag, so `latest` never moves back (.github#188).
- Publishes with `--ignore-scripts --provenance=false`: GitHub Packages takes
  no provenance (npmjs keeps it), and the flag wins over a packed
  `publishConfig.provenance`.
- Pre-releases are not mirrored. An npmjs `latest` that is not `X.Y.Z`
  fails; pass an `X.Y.Z` `version` to mirror a release instead.

The first publish creates the package on GitHub Packages, linked to the
repo through `package.json`'s `repository`. Repos that install it from their
workflows need read access on it (**Package settings → Manage Actions
access**).
