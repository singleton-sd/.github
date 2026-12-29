- **The caller contract warns on a `docker://` step not pinned by digest**
  (.github#412, step 1). `check-caller-contract` used to accept any
  `uses: docker://…` as a local step. A tag can be moved, so the image a
  caller's job runs could change with no diff. A `docker://` image without
  `@sha256:<digest>` is now the `docker-digest` warning, in caller workflows
  and in `workflow-templates/`. Pato chose option A: the warning becomes an
  error in the next `v1` release. The starter workflows have no `docker://`
  steps. Callers on `@v1` see a warning only. Known gap: a `docker://` step
  inside the caller's own composite or container action is not read yet
  (.github#426).
