- **check-node-setup names the file it could not read** (.github#417).
  An action or script it follows from a workflow (a local
  `actions/*/action.yml` that doesn't parse, or a `scripts/*.sh` it can't
  read) now fails with that file's path in the one encoded `::error::`
  line, as an unreadable workflow already did.
