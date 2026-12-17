import "../no-credentials.mjs";
import { readFileSync } from "node:fs";

const html = readFileSync("dist/index.html", "utf8");
if (!html.includes("<title>Fixture app</title>")) {
  console.error("dist/index.html is missing the fixture title");
  process.exit(1);
}
console.log("fixture e2e passed");
