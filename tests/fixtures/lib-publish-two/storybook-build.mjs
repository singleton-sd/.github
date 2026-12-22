// lib-publish self-test (.github#125): stands in for `storybook build`.
// Writes a static storybook-static/ with index.html at its root, the shape
// storybook-build checks before upload.
import { mkdirSync, writeFileSync } from "node:fs";

const out = "storybook-static";
mkdirSync(`${out}/assets`, { recursive: true });
writeFileSync(`${out}/index.html`, "<!doctype html><title>lib-publish-two Storybook</title>\n");
writeFileSync(`${out}/assets/stories.json`, '{"v":5,"entries":{}}\n');
console.log(`OK wrote ${out}/index.html`);
