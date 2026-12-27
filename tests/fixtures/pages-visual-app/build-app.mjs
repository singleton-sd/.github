// An app frontend's build under another script name (build_script: build:app),
// with no token. The pages are the marketing fixture's: one changed, one not.
import "./no-credentials.mjs";
await import("../pages-visual/build.mjs");
