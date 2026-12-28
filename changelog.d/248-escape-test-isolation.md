- **workflow-command-escape test runs inline steps in an empty environment;
  self-test clears a leftover Verdaccio container** (.github#248).
  `scripts/workflow-command-escape.test.sh` now runs every case (extracted
  inline steps, direct script runs and the fail() helper scans) with `env
  -i`, so in `self-ci` the job's tokens and its `GITHUB_ENV`, `GITHUB_PATH`,
  `GITHUB_STATE` and `GITHUB_OUTPUT` files never reach the code under test
  (inline steps get files under the test's temp dir). A probe case pins it.
  `step()` already checked each case's exit code. `self-test`'s
  `npm-publish-ok` "Start Verdaccio" step runs `docker rm -f
  npm-publish-registry` before `docker run`, and its comment names `runs-on:
  ubuntu-latest`.
