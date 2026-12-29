- **The caller contract reads the caller's own composite and container
  actions** (.github#426). `check-caller-contract` read only a caller's
  `.github/workflows/` and `workflow-templates/`, so a tag-pinned action, a
  `docker://` tag or a banned step inside the caller's own `action.yml` went
  unseen. Every `action.yml` and `action.yaml` under `actions/` and
  `.github/actions/` of the scanned directory is now read, plus every local
  action (`uses: ./path`) a workflow or composite step names, resolved from
  the checkout root. Composite steps and a container action's `runs.image`
  get the same checks as workflow steps. Symbolic links are followed inside
  the checkout, as the runner follows them; a link out of it or an
  unreadable entry is an `action-unread` warning, and `node_modules` is
  skipped. Following Pato's .github#412 rollout, every finding there, a
  parse error included, is a warning for one `v1` release, and becomes an
  error with .github#412 step 2. Callers on `@v1` see warnings only. The
  plain copy of each finding now starts with `warning: ` or `error: `.
