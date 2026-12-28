- **scripts: more entry points print a thrown error as one encoded
  `::error::` line** (part of .github#311). `check-runner-policy.mjs`,
  `smoke-live.mjs`, `summarize-actionlint.mjs`, `summarize-gitleaks.mjs`,
  `gitleaks-log-opts.mjs` and `npm-optional-missing.mjs` no longer print an
  error message raw. A CR or LF in it (from a path, a ref, an argument or a
  lock file) could start a log line the runner reads as a command such as
  `::stop-commands::`. `check-runner-policy.mjs` now exits 2 on such an
  error, where Node's uncaught exit 1 read as "findings" with no JSON, so
  the security-scan step passed. `pages-visual*.mjs`, `lib-publish-verify.mjs`,
  `pages-env-apply.mjs` and `check-node-setup.mjs` are left to their
  owners' queues.
