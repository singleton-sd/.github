- **Edge cases in the caller's action.yml scan** (.github#428), each a
  warning today and an error from .github#412 step 2:
  - an `actions/` or `.github/actions/` that is itself a link to the
    scanned directory or a parent of it, or a link inside them back to the
    scanned directory, is reported, not walked;
  - security-scan's own checkout of this repository
    (`.github-workflows-src`) is excluded from the walk and from
    `uses: ./path` with the new `--exclude` option, so its actions are not
    blamed on the caller;
  - `--repo-root` and `--root` are resolved to real paths, so a symbolic
    link in the workspace path no longer turns messages into `../` paths;
  - an `action.yaml` beside an `action.yml` that links out of the checkout
    is not read, because the runner loads that `action.yml`.
