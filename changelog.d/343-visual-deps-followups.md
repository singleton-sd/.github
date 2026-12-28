- **pages-visual-deps: the fetch folder is the project root** (.github#343).
  Each lockfile's fetch folder now also gets an empty `package.json`, and
  `pnpm fetch` runs with `NPM_CONFIG_WORKSPACE_DIR` set to that folder.
  Before, pnpm 10 searched upward. A `package.json` or `pnpm-workspace.yaml`
  left above `RUNNER_TEMP` on a reused runner would pick the pnpm version,
  and a parent `package.json` folder's `.npmrc`, with its registry, would be
  read instead of the workflow's. Checked with pnpm 10.28 and 11.29 under a planted
  parent `package.json`, `pnpm-workspace.yaml` and `.npmrc`: the version and
  registry now come from the fetch folder, and a single-project lockfile and a workspace
  lockfile both fetch and then install offline as before. Also from #340's
  review:
  - the sparse-checkout comment now says a `pnpm-lock.yaml` or
    `pnpm-workspace.yaml` inside such a folder still matches;
  - a test pins the hash-suffix error text.
- **Correction to the .github#332 entry:** a folder named `package.json`,
  `pnpm-lock.yaml` or `pnpm-workspace.yaml` doesn't stay out completely. A
  `pnpm-lock.yaml` or `pnpm-workspace.yaml` inside it, such as
  `pnpm-lock.yaml/pnpm-lock.yaml`, is still checked out, like any file with
  those names. Its other files stay out. The lockfile lookup takes only
  regular files beside the working directory, so a folder is never used.
