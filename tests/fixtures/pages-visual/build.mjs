// pages-visual fixture (.github#127): one page that never changes and one
// that differs between the base and the pull request build, because it
// holds the folder it was built in (the base builds under visual-base/).
import { mkdirSync, writeFileSync } from "node:fs";

mkdirSync("dist/changed", { recursive: true });
writeFileSync("dist/index.html", "<!doctype html><title>Unchanged</title><h1>Same on every build</h1>\n");
writeFileSync("dist/changed/index.html", `<!doctype html><title>Changed</title><p>${process.cwd()}</p>\n`);
writeFileSync("dist/.nojekyll", "");
