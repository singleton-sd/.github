import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["src/app.service.ts", "src/app.service.spec.ts", "src/main.ts"];
for (const rel of files) {
  const text = readFileSync(join(root, rel), "utf8");
  if (text.includes("\t")) {
    console.error(`format: ${rel} contains tabs`);
    process.exit(1);
  }
  if (text.split("\n").some((line) => line.endsWith(" "))) {
    console.error(`format: ${rel} has trailing space`);
    process.exit(1);
  }
}
console.log("OK format");
