- **Yarn 1's compile cache is off in every shared job** (.github#481). Every
  workflow and every composite action step sets `DISABLE_V8_COMPILE_CACHE=1`
  beside `NODE_DISABLE_COMPILE_CACHE`. Yarn 1 ignores Node's switch and keeps
  compiled code in a folder of its own under the temp directory, which
  `actions/setup-node` can load via `yarn --version` on a reused runner.
  `scripts/check-compile-cache.mjs` requires both, and `id-token-jobs`
  allows exactly this name and value.
