- **docs/security.md: when not to re-run a release after the token pool was down** (.github#492).
  For a release or publish run, **Re-run failed jobs** only when no other
  release run waits or runs. If the old run stopped before its tag was
  pushed and a newer run exists, leave it: the newer run releases its
  commits. After 7 days the `release-version.yml` bundle is gone too, so
  start a new run (`docs/release.md`).
