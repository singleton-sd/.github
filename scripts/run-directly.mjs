// True when the calling module is the script node was started with, also
// through a symlinked path such as a symlinked runner workspace
// (.github#334). Comparing path.resolve(argv[1]) or its file URL with
// import.meta.url fails there: node resolves symlinks in import.meta.url but
// not in argv[1], so the script would exit 0 without doing anything.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function runDirectly(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
