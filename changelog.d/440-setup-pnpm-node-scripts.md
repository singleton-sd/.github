- **setup-pnpm-node: every `run:` is one pinned script call**
  (.github#440). Reject, guard, resolve, pnpm-setup-tmp, store, record
  and the job summary move into `scripts/setup-pnpm-node*.sh` /
  `scripts/pnpm-setup-tmp.sh`. Same shape as
  `actions/azure-oidc-login`.
