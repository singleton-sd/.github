- **pages-visual scripts print caller and API text safely** (part of .github#311).
  `pages-visual.mjs` now writes five more plain lines through `printable()`: the
  head a merged event names, the head a pull request moved to, the report
  artifact and its run, and a retried request's path. A CR or LF in one of
  them could have started a log line the runner reads as a command such as
  `::stop-commands::`. A test now pins that `pages-visual-images.mjs` prints a
  thrown error as one encoded `::error::` line; both scripts already did.
