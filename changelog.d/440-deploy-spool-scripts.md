- **deploy-spool: every `run:` is one pinned script call**
  (.github#440). Timeout check, caller summary line and `exec python3 -I`
  of `scripts/deploy-spool.py` move into `scripts/deploy-spool.sh`. Same
  shape as `actions/azure-oidc-login`.
