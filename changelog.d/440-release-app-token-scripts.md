- **release-app-token: every `run:` is one pinned script call**
  (.github#440). Wrappers that `cd` to the repo root are gone; logout and
  the job summary move into `scripts/release-app-token-logout.sh` and
  `scripts/release-app-token-summary.sh`. Same shape as
  `actions/azure-oidc-login`.
