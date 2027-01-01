- **app-image-test.yml: one shared image test job** (.github#528). Callers
  pin `@v1`. The job checks out the caller without persisted credentials and
  runs `test/image.test.sh` (or `script`) with `IMAGE_TEST_REQUIRED=1` and
  `NODE_AUTH_TOKEN` (`packages: read`). A fork's pull request is skipped.
  `script` and `working_directory` must stay inside the checkout. Private
  callers default to `singleton-ci-docker`; `docker_runs_on` replaces it.
  Timeout 30 minutes. Not a job in `app-verify.yml`: a `packages: read` job
  there could break callers that grant only `contents: read`.
