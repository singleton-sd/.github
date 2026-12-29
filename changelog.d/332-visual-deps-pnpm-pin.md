- **pages-visual-deps: the fetch pnpm is the checked one** (.github#332).
  "Check the pnpm version" now outputs the checked `packageManager` version,
  and "Set up pnpm" passes it to pnpm/action-setup as `version:`. Before,
  the action preferred `devEngines.packageManager.version`, which the check
  never saw, so a pull request could pick an older pnpm, such as 7, for the
  token fetch. A `devEngines.packageManager` that names another version or
  tool, a range, or an array is now refused. Both sparse checkouts add
  `!name/` lines, so a folder named `package.json` or `pnpm-lock.yaml` and
  its contents stay out. A symlinked `package.json` or lockfile is refused
  before it is read or copied. The error now says the `+sha…` suffix isn't
  checked. Tests in `scripts/pages-visual-inputs.test.sh`.
