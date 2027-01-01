- **pages-deploy-app.yml: log out of Azure even when Key Vault read fails**
  (.github#294). The deploy job's `Log out of Azure` step now uses
  `always()`, still skipped on a dry run and when the newest-tag check
  skipped the login. `actions/azure-oidc-login` does not sign out itself.
