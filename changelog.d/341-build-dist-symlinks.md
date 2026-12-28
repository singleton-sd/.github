- **pages-build, pages-build-app-config: refuse symlinks in dist before upload** (.github#341).
  A new step, "Refuse symlinks in dist", runs right before "Upload dist".
  upload-artifact follows a symlink and uploads its target, so a build output
  holding `dist/src -> ../src` or `dist/g -> ../.git` published the caller's
  source or git history; the earlier check only refused symlinks that leave
  the workspace. Any symlink in `dist_path`, at any depth and dangling or
  not, now fails the job, and so does a `dist_path` that is the workspace
  root (it would upload `.git`). `dist_path` itself may still be a symlink
  inside the workspace. A build that links files into its output must copy
  them instead. pages-build-app's `functions: false` upload gets the same
  check after .github#313.
