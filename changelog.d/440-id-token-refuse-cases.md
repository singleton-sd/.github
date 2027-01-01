- **id-token-jobs: refuse `command`/`builtin` wrappers and the other
  engineering#902 cases** (.github#440). `scripts/id-token-jobs.py` now
  drops leading `command` or `builtin` (including nested wrappers) before
  the builtin checks, so `command printf -v NAME`, `command command printf`,
  `command read` and `command unset` are read as those builtins. `wait -p NAME`, `unset 'NAME[0]'`, unsetting
  `RUNNER_TEMP`, a second path prefix after `$GITHUB_WORKSPACE`,
  `..` after a symlink in the checkout, and `npm ci --prefix` after `cd`
  are refused the same way. Tests in `scripts/id-token-jobs.test.sh`.
