// A temp folder for a test file, removed when its tests end, also when one
// fails (.github#480).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const folders = [];
after(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

export function tempFolder(prefix) {
  folders.push(mkdtempSync(join(tmpdir(), prefix)));
  return folders.at(-1);
}
