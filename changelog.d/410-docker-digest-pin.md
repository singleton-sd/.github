- **lint-contract requires `docker://` steps to be pinned by digest**
  (.github#410). A `uses: docker://image:tag` step was skipped like a local
  `./` action, so it escaped the pin rule, and zizmor's policy here doesn't
  flag it either. A tag can be moved, so the image a job runs could change
  with no diff. Now anything but `docker://<image>@sha256:<64 hex>` fails as
  `unpinned uses`, and the same goes for a Docker container action's
  `runs.image`. Digest pins are not added to `actions.lock`, which lists
  repository actions only. No workflow here has a `docker://` step.
