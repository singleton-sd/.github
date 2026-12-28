# Deploy

GitHub Pages deploys live under [`docs/pages.md`](pages.md)
(`pages-deploy-production.yml`; `pages-deploy.yml` is deprecated,
.github#360).

## actions/deploy-spool

Composite action that deploys an image **by digest** through the coolify-1
spool hook (`rules/deploys.md`, ADR-025 D6). One schema-2 request names
every Coolify service of the repo, so they restart together (decision 2A on
#27). `kind: db-migrate` sends a `<p>-db` migrate image instead (decision 3A
on #28). Details, request and status formats:
[`actions/deploy-spool/README.md`](../actions/deploy-spool/README.md).

Real deploys wait for the hook to accept schema 2 (engineering#26) and the
`db-migrate` kind (engineering#63). Until then only `dry_run` is exercised
(`self-test`) together with `scripts/deploy-spool.test.sh` against a fake hook.

Other shared deploy workflows are not built until two callers exist.
