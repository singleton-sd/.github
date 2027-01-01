- **app-config-read: every `run:` is one pinned script call**
  (.github#440). Prefix, store, keys, logout, prod-store count and the job
  summary move into `scripts/app-config-read-*.sh`. Same shape as
  `actions/azure-oidc-login`. `check-node-setup` follows
  `bash --noprofile --norc` of those scripts, and does not treat
  POSIX `[[:class:]]` as a `[[` test, so a caller still gets the
  Node-before-setup warning from `app-config-read-keys.sh`.
