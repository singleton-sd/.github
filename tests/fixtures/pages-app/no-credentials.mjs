// pages-build-app.yml keeps credentials out of build and e2e steps.
// Fail loudly if one ever reaches caller code.
const leaked = [
  "NODE_AUTH_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
].filter((name) => process.env[name]);
if (leaked.length > 0) {
  console.error(`credential visible to caller code: ${leaked.join(", ")}`);
  process.exit(1);
}
