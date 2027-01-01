- **pages-build-app: refuse symlinks in the build output before upload** (.github#341).
  "Refuse symlinks in dist" now runs before "Upload build output" even
  when `functions` is false, so a `dist/src -> ../src` or `dist/g ->
  ../.git` link cannot publish the caller's source or git history.
  All three Pages build workflows also refuse a `dist_path` that resolves
  to `.git` itself (for example `dist -> ../.git`). Tests in
  `scripts/pages-build-dist-symlinks.test.sh`.
