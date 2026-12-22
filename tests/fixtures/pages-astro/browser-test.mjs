// Fixture browser test for pages-build.yml browser_test_script (.github#128):
// checks that it runs after the build and leaves a marker outside dist (the
// workflow fails if a browser test changes the built site).
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dist = process.env.DIST_PATH || "dist";
if (!existsSync(join(dist, "index.html"))) {
  console.error(`browser test: ${dist}/index.html is missing; the build must run first`);
  process.exit(1);
}
writeFileSync(".browser-test-ran", "ok\n");
if (process.argv.includes("--write-dist")) {
  writeFileSync(join(dist, "report.html"), "<p>report</p>\n");
}
console.log("fixture browser test passed");
