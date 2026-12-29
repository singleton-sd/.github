- **self-test `release-oidc-subject` checks Dependabot PRs too** (.github#401).
  The step skipped every Dependabot run as having "no OIDC token or
  variables", but a same-repo Dependabot PR gets the repo variables, and
  very likely the OIDC token (the job's permissions raise its token). A Dependabot run with an OIDC token and both release
  variables is now probed like any other; only a Dependabot run missing one
  of them skips, with a warning. Anyone else still fails without them, and a
  fork PR still skips. The replay test
  also pins `token-write-probe`'s empty-`HEAD_REPO` case (fail closed, 403).
