// pages-visual app fixture (.github#277): the job that builds and runs pull
// request code holds no token. Fail if a package token, the run's token or an
// OIDC request token reaches the build or the screenshot script.
for (const name of ["NODE_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"]) {
  if (process.env[name]) {
    console.error(`${name} reached ${process.argv[1]}`);
    process.exit(1);
  }
}
