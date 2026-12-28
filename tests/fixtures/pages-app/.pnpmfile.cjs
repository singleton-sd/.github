// pages-build-app fixture (.github#282): pnpm loads this file on install.
// The token fetch must never load it (the fetch sees only the lockfile), so
// fail if the package token, or an OIDC request token, is present.
for (const name of ["NODE_AUTH_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"]) {
  if (process.env[name]) {
    throw new Error(`.pnpmfile.cjs loaded with ${name} set`);
  }
}
module.exports = { hooks: {} };
