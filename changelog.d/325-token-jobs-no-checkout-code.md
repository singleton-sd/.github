- **Token-holding jobs no longer let setup steps run checkout files**
  (.github#325). Every `python3` in a shared script now runs with `-I`, so a
  `json.py` (or any module name) in a caller checkout is never imported in
  its place. That covers `azure-kv-read.sh` and
  `release-app-config-read.sh`, which run in the `release-app-token`
  composite. `scripts/python-isolation.test.mjs` fails on a `python3`
  without `-I` in shared scripts, actions and reusable workflows.
  lib-publish's `tag` and release-version's `push`, which hold `id-token:
  write`, now check the caller's commit out under `caller/` instead of the
  workspace root, so setup-node, `azure/login` and the composite's `az`
  calls (`az` is Python too) never run among the caller's files. Their git
  steps run in `caller/`. Both jobs first clear the workspace, so a reused
  self-hosted workspace's old root checkout (caller files, a stale auth
  header) is gone, and setup-node runs with `package-manager-cache: false`,
  so it never starts npm or pnpm there. An absolute `working_directory` that
  resolves inside the workspace, which `plan` accepts, is mapped to the same
  path under `caller/`. release-version `push` runs its script by the
  workspace's physical path: through a symlinked workspace the script's main
  check made it a silent no-op. setup-node also keeps `YARN_IGNORE_PATH=1`,
  for a reused workspace with caller files left at the root. The test fails
  on a token job that checks the caller out at the root. The self-test job
  `token-setup-isolation` plants a `.yarnrc` marker and shows it runs
  without the guard and not with it. `scripts/token-jobs-replay.test.mjs`
  replays both jobs' steps from the workflow YAML against a local bare
  origin: the checkout into `caller/`, the git and release commands,
  `core.hooksPath`, and the branch and tag push.
