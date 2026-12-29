- **self-test: every push to `main` runs the live Pages deploy proof**
  (.github#404). A Dependabot-actor push to `main` used to run the deploy dry
  and pass with a warning, on the premise that it gets no OIDC token or
  variables, which .github#401 showed is wrong for the variables and very
  likely for the token. That let such a commit move the tag with no live
  proof. Now no push to `main` may run dry. No Dependabot-actor push to
  `main` has happened in this repository; if one does and can't log in, it
  fails closed. `docs/pages.md` is updated, including its claim that a
  Dependabot PR's token is read-only. `release-oidc-subject`'s Dependabot
  warning now names what was missing (OIDC token, client ID or tenant ID).
  Correction to the .github#401 entry: a same-repo Dependabot PR gets the
  repo variables and very likely the OIDC token; the token isn't confirmed
  until a Dependabot run probes it.
