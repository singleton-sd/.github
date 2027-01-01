- **assets-build: every `run:` is one pinned script call**
  (.github#440). Plan, install, validate/test/build, pack, verify and the
  job summary move into `scripts/assets-build-*.sh`. Same shape as
  `actions/azure-oidc-login`.
