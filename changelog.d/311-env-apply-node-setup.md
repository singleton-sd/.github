- **pages-env-apply and check-node-setup print a thrown error as one encoded
  `::error::` line** (.github#311). Before, `pages-env-apply.mjs` ran its CLI
  with no catch, so Node printed the raw message, cause and stack.
  `check-node-setup.mjs` caught only the YAML read, so a missing workflows
  folder or a followed file it could not read did the same. A CR or LF in
  such a message (a path, for example) could start a log line the runner
  reads as a command such as `::stop-commands::`. `check-node-setup.mjs`
  exits 2 on such an error, as for an unreadable workflow. It also prints an
  unknown option printable.
