// pages-visual app fixture (.github#277): node_auth_token is for the fetch
// step only. Fail if it, or an OIDC request token, reaches the build or the
// screenshot script.
for (const name of ["NODE_AUTH_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"]) {
  if (process.env[name]) {
    console.error(`${name} reached ${process.argv[1]}`);
    process.exit(1);
  }
}
