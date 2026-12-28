// Prints the optional packages of a package-lock.json that are built for this
// platform but are not in node_modules, one per line. npm ci exits 0 when
// such a package fails to download (singleton-sd/engineering#449).
//
// Usage: node npm-optional-missing.mjs <project directory>
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorText, escapeData } from './workflow-command.mjs';

const dir = process.argv[2] ?? '.';
const lock = join(dir, 'package-lock.json');
const allows = (list, value) =>
  !list || (!list.includes(`!${value}`) && (list.every((v) => v.startsWith('!')) || list.includes(value)));
// Same test npm uses: only glibc builds of Node report a glibc version.
const libc = () => (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl');

// .github#311: an unreadable or invalid lock file is one encoded ::error::
// line on stderr (stdout is the list), not Node's raw report.
try {
  const { packages = {} } = existsSync(lock) ? JSON.parse(readFileSync(lock, 'utf8')) : {};
  for (const [path, pkg] of Object.entries(packages)) {
    // Without os or cpu, npm may skip the package because its parent is for
    // another platform, so a missing one proves nothing.
    if (!pkg.optional || !(pkg.os || pkg.cpu)) continue;
    if (!allows(pkg.os, process.platform) || !allows(pkg.cpu, process.arch)) continue;
    if (pkg.libc && !(process.platform === 'linux' && allows(pkg.libc, libc()))) continue;
    if (!existsSync(join(dir, path, 'package.json'))) console.log(path);
  }
} catch (error) {
  process.stderr.write(`::error::${escapeData(`npm-optional-missing: ${errorText(error)}`)}\n`);
  process.exit(1);
}
