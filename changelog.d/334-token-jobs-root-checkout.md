- **Token jobs: root-checkout exemptions pinned, lib-publish record and
  publish guarded, release scripts run through a symlink** (.github#334).
  `scripts/python-isolation.test.mjs` now also counts jobs that mint a
  GitHub App token as token jobs. pages-deploy `deploy` and db-template-sync
  `sync` keep the caller's checkout at the workspace root, because
  JamesIves/github-pages-deploy-action (also inside
  rossjrw/pr-preview-action) and actions-template-sync use
  `GITHUB_WORKSPACE` as their repository. Their steps run only bash,
  coreutils, git, gh and `python3 -I` there. The test pins each job by a
  hash of the whole job and the workflow's env, defaults and permissions, so
  any change fails until someone re-checks it and updates the hash.
  lib-publish `record` and `publish` start with "Clear the workspace" like
  `tag`, and their setup-node runs with `package-manager-cache: false` and
  `YARN_IGNORE_PATH=1`. `lib-release.mjs`, `release-version-push.mjs`,
  `lib-publish-verify.mjs` and `assets-publish.mjs` use the new
  `scripts/run-directly.mjs`, which compares real paths: through a symlinked
  workspace they used to exit 0 without doing anything, so `publish` could
  pass without publishing (`scripts/run-directly.test.mjs`).
