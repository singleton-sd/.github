import "./no-credentials.mjs";
import { mkdirSync, writeFileSync } from "node:fs";

const appEnv = process.env.PUBLIC_APP_ENV ?? "unset";
mkdirSync("dist", { recursive: true });
writeFileSync(
  "dist/index.html",
  `<!doctype html><html><head><title>Fixture app</title></head><body><h1>pages-app fixture</h1><p data-env="${appEnv}"></p></body></html>\n`,
);
