- **pages-deploy-app: nits from the #300 review** (.github#323).
  `scripts/pages-app-output-check.sh` refuses a symlink inside the build
  output; the output folder itself may still be one. That matters where the
  script runs before an upload, because upload-artifact uploads a symlink's
  target: lib-publish's storybook-build, which refused them before, and
  pages-build-app with `functions: true`, which now also refuses a symlink
  that points inside the output. In pages-deploy-app it is a backstop,
  because a downloaded artifact holds no symlinks. pages-build-app with
  `functions: false` still uploads without this check (.github#341).
  When `newest_release_tag` is set and a real deploy (not a dry run) fails,
  the job summary says the release was already published, so the packages
  are not affected, and that you can re-run the failed jobs. That hint came
  from the old Storybook deploy job. A comment explains why the deploy job
  keeps `id-token: write` on dry runs, which never log in. Tests:
  `scripts/pages-app-output-check.test.sh` and the new
  `scripts/pages-deploy-app-summary.test.sh`.
