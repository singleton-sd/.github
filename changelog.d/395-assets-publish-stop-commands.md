- **The assets publish jobs run npm publish with workflow commands stopped**
  (.github#395). npm's warnings and file list quote the caller's manifest
  values and file names (`No bin file found at <bin>`). The runner reads the
  legacy `##[name]` form anywhere in a line, so a crafted manifest could run
  a workflow command in a job that holds `packages: write` or
  `id-token: write`. Two jobs now run `npm publish` through
  `scripts/commands-stopped.mjs` (.github#394), after dropping setup-node's
  `tsc` and `eslint` problem matchers, which read lines even while commands
  are stopped:
  - `assets-publish-github-packages.yml` (`scripts/assets-github-packages.sh`);
  - the npmjs job of `assets-publish.yml`.
  A failure is reported after commands resume, and a wrapper that exits 0
  without running npm fails the step.
