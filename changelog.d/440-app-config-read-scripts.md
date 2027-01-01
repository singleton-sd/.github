- **app-config-read: every `run:` is one pinned script call**
  (.github#440). Prefix, store, keys, logout, prod-store count and the job
  summary move into `scripts/app-config-read-*.sh`. Same shape as
  `actions/azure-oidc-login`.
