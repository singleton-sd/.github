- **pages-deploy-app.yml: print the deploy job's OIDC claims**
  (.github#531). Before the Azure login, and on dry runs too, the deploy
  job prints `sub`, `repository_id`, `ref`, `event_name` and
  `job_workflow_ref` of its GitHub OIDC token (audience
  `api://AzureADTokenExchange`). The token and the request token are
  never printed.
