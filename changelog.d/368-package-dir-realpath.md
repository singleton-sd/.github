- **lib-publish: no symlink in a package path** (.github#368).
  `readPackages` in `scripts/lib-release.mjs` now refuses a `packages`
  entry whose folder or `package.json` is a symlink in the caller's
  commit, and asks for the real folder instead. One leading outside the
  working directory let tag's bump commit rewrite a `package.json` outside
  `caller/` while the write token was in the job. One inside broke the bump
  commit anyway: git won't stage a path through a symlink, so tag failed or
  left the version out. plan, apply and resume use the same check. The
  working directory itself may still be reached through a symlink.
