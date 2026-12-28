// An app frontend's build under another script name (build_script: build:app),
// with no token. Its one dependency comes from the store pages-visual-deps.yml
// fetched (installed offline), so the self-test proves the fetch-then-offline
// path. The pages are the marketing fixture's: one changed, one not.
import "./no-credentials.mjs";
import isNumber from "is-number";
if (!isNumber(1)) throw new Error("is-number did not load");
await import("../pages-visual/build.mjs");
