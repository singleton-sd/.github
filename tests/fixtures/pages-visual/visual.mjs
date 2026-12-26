// A stand-in for screenshots: compares each built page with the base build
// and writes the report and manifest.json the shared workflow reads.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pages = (dir) =>
  readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".html")).map(String).sort();
const baseDir = process.env.VISUAL_SKIP_BASE === "1" ? "" : process.env.VISUAL_BASE_DIR;
// One transparent pixel: pages-visual-images.yml stores real PNG files only.
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const routes = [];
const summary = { changed: 0, new: 0, unchanged: 0, changedRoutes: [], newRoutes: [] };
for (const page of pages("dist")) {
  const route = `/${page.replace(/index\.html$/, "")}`;
  const base = baseDir ? join(baseDir, page) : "";
  let status = "unchanged";
  if (!base || !existsSync(base)) {
    status = "new";
    summary.new += 1;
    summary.newRoutes.push(route);
  } else if (readFileSync(base, "utf8") === readFileSync(join("dist", page), "utf8")) {
    summary.unchanged += 1;
  } else {
    status = "changed";
    summary.changed += 1;
    summary.changedRoutes.push(route);
  }
  for (const viewport of ["desktop", "mobile"]) routes.push({ route, viewport, status, prFile: `pr/${viewport}.png` });
}
summary.hasDiffs = summary.changed + summary.new > 0;
mkdirSync("test-results/visual/pr", { recursive: true });
for (const viewport of ["desktop", "mobile"]) writeFileSync(`test-results/visual/pr/${viewport}.png`, pixel);
const manifest = { headSha: process.env.VISUAL_HEAD_SHA, baseSha: process.env.VISUAL_BASE_SHA, summary, routes };
writeFileSync("test-results/visual/manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync("test-results/visual/index.html", `<!doctype html><title>Visual report</title><pre>${JSON.stringify(summary)}</pre>\n`);
console.log(JSON.stringify(summary));
