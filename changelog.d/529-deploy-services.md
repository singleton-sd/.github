- **deploy-services.yml: one shared check of what a repo may deploy** (.github#529).
  Refuses a public repository, checks the repository name against the
  deploy-spool app name rule, reads `deploy/services.json` (or `services_file`
  under `working_directory`) and returns `app` and `services` for
  `actions/deploy-spool`. Each listed service must be an `apps/<name>` folder
  the image builds. The deploy job stays in the caller. Script:
  `scripts/deploy-services.py`. Callers are not moved yet.
