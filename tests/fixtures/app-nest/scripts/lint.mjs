import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["src/app.service.ts", "src/app.service.spec.ts", "src/main.ts"];
for (const rel of files) {
  const text = readFileSync(join(root, rel), "utf8");
  if (text.includes("TODO") || text.includes("FIXME")) {
    console.error(`lint: ${rel} contains TODO/FIXME`);
    process.exit(1);
  }
}
console.log("OK lint");
