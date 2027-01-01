- **deploy-spool: every `run:` is one pinned script call**
  (.github#440). Timeout check, caller summary line and `exec python3 -I`
  of `scripts/deploy-spool.py` move into `scripts/deploy-spool.sh`. The
  composite `run:` is `exec bash --noprofile --norc` so a job cancel still
  reaches Python. Same shape as `actions/azure-oidc-login`.
