// Writes the folders Playwright writes, for the e2e report artifact (.github#512).
import { mkdirSync, writeFileSync } from "node:fs";

mkdirSync("playwright-report", { recursive: true });
mkdirSync("test-results/home", { recursive: true });
writeFileSync("playwright-report/index.html", "<title>Fixture report</title>\n");
writeFileSync("test-results/home/desktop.png", "fixture\n");
await import("./check.mjs");
