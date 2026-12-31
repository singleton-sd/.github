- **app-verify: the arm64 image smoke is a job of its own** (.github#511): with `image_smoke: true`, a new job `image-smoke` builds and checks the `linux/arm64` image, beside the verify job. In private repos only that job waits for the one arm64 runner, `singleton-ci-docker`. Install, typecheck, lint, format check, build and tests now run on the `singleton-home-1` amd64 runners, as they do without `image_smoke`. What changes for a caller with `image_smoke: true`:
  - Its tests run on amd64 instead of arm64.
  - The run has one more check, `<caller job> / image-smoke`. The names of the other checks stay the same. A repo that requires checks by name must add it.
  - The image is built from a clean checkout, and also when the verify job fails.
  - `docker_runs_on`, if set, applies to its verify job only with `docker`, `redis_server`, `redis` or `postgres`. Otherwise that job follows `runs_on`. If you set `runs_on` to runners without Docker and your tests need it, set `docker: true` too.

  Without `image_smoke` nothing changes, except that `image-smoke` is listed as a skipped job.
