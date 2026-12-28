- **lib-publish: `npm publish` runs with workflow commands stopped**
  (.github#387). npm's warnings quote caller manifest values (`No bin file
  found at <bin>`), and the runner reads the legacy `##[name]` form
  anywhere in a line, so a crafted `bin` could run a command in the publish
  job. The new `scripts/commands-stopped.mjs` runs a command between
  `::stop-commands::<random token>` and `::<token>::`, with its stdout and
  stderr on one stream; the publish step wraps `npm publish` in it and
  reports a failure after commands resume. The step first removes
  setup-node's `tsc` and `eslint-*` problem matchers, which read lines even
  while commands are stopped. The registry's answer to `npm
  view` is echoed in the "other contents" error only if it is a `sha512-`
  integrity.
