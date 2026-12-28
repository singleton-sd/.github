- **pages-build, pages-build-app-config: refuse symlinks in dist before upload** (.github#341).
  A new step, "Refuse symlinks in dist", runs right before "Upload dist".
  upload-artifact follows a symlink and uploads its target, so a build output
  holding `dist/src -> ../src` or `dist/g -> ../.git` published the caller's
  source or git history; the earlier check only refused symlinks that leave
  the workspace. Any symlink in `dist_path`, at any depth and dangling or
  not, now fails the job, and so does a `dist_path` that resolves to the
  workspace root through a symlink such as `dist -> ..` (it would upload
  `.git`; upload-artifact already refuses `.` or `..` segments such as
  `./.` or `site/..`).
  `dist_path` may otherwise be a symlink inside the workspace. A build that
  links files into its output must copy them instead. pages-build-app's
  `functions: false` upload gets the same check after .github#313.
- **Correction to the .github#323 entry:** pages-build.yml and
  pages-build-app-config.yml now run the symlink check (.github#341); only
  pages-build-app with `functions: false` still skips it.
