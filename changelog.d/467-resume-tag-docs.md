- **docs: the example lib-publish caller has a `resume_tag` dispatch input** (.github#467).
  Kits that copy it get a Run workflow form field and pass it to
  `lib-publish.yml` only on `workflow_dispatch`. The Storybook recovery
  steps say the caller must have that input; without it, a plain dispatch
  still works while the default branch is at the `chore(release)` commit.
  After adding a Pages project to the allow list, start a new run with
  `dry_run` off.
