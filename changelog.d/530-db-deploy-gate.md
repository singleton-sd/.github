- **New `db-deploy-gate.yml`** (.github#530): the `check` and `ci passed`
  jobs that were inline in each `<p>-db` `deploy.yml` (is the deploy
  turned on, is the repo private, are the runner labels valid, then wait
  until `ci.yml` passed on this commit). Callers pass `migrate_runs_on`
  from `vars.DB_MIGRATE_RUNS_ON`. No secret and no checkout of the
  caller. Moving the callers is a follow-up.
