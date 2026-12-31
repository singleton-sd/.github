#!/usr/bin/env node
/**
 * Check the staged autofix change before it is committed (#49). Run in the
 * caller checkout with the change staged (git add / git apply --index).
 * Env: WORKING_DIRECTORY (default .), PATCH_FILE (optional, size check).
 *
 * Allowed: content changes to regular files (mode kept) and new regular
 * files (100644), all under working_directory, at most MAX_FILES files and
 * MAX_PATCH_BYTES. Refused: deletes, renames, copies, type or mode changes,
 * symlinks, submodules, binary files, and anything under .github/ or a
 * .git* control file (.gitmodules, .gitattributes, .gitignore). A lint or
 * format fixer never needs those, and the push token must not change CI.
 * Prints the changed files, one per line.
 */
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { endWith } from './end-with.mjs';
import { errorText, escapeData } from './workflow-command.mjs';

export const MAX_FILES = 500;
export const MAX_PATCH_BYTES = 2 * 1024 * 1024;

/** raw: `git diff --cached --raw -z --no-renames`; numstat: `git diff --cached --numstat -z --no-renames`. */
export function checkStaged({ raw, numstat, workingDirectory = '.', patchBytes = 0 }) {
  const errors = [];
  const files = [];
  const parts = raw.split('\0').filter((p, i, a) => !(p === '' && i === a.length - 1));
  for (let i = 0; i < parts.length; i += 2) {
    const meta = parts[i];
    const file = parts[i + 1];
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta ?? '');
    if (!m || file === undefined) {
      errors.push(`unreadable diff entry ${JSON.stringify(meta)}`);
      break;
    }
    const [, oldMode, newMode, status] = m;
    files.push(file);
    if (status === 'M') {
      if (oldMode !== newMode) errors.push(`${file}: mode change ${oldMode} -> ${newMode}`);
      else if (newMode !== '100644' && newMode !== '100755') errors.push(`${file}: not a regular file (${newMode})`);
    } else if (status === 'A') {
      if (newMode !== '100644') errors.push(`${file}: new file with mode ${newMode}`);
    } else {
      errors.push(`${file}: status ${status} (only content changes and new files)`);
    }
    const top = file.split('/')[0];
    if (top === '.github' || /^\.git(modules|attributes|ignore)$/.test(path.posix.basename(file)) || top === '.git') {
      errors.push(`${file}: autofix never changes .github/ or git control files`);
    }
    if (workingDirectory !== '.' && workingDirectory !== '') {
      const wd = workingDirectory.replace(/\/+$/, '');
      if (file !== wd && !file.startsWith(`${wd}/`)) errors.push(`${file}: outside working_directory ${wd}`);
    }
  }
  for (const line of numstat.split('\0')) {
    if (line.startsWith('-\t-\t')) errors.push(`${line.slice(4)}: binary change`);
  }
  if (files.length > MAX_FILES) errors.push(`${files.length} files changed; at most ${MAX_FILES}`);
  if (patchBytes > MAX_PATCH_BYTES) errors.push(`patch is ${patchBytes} bytes; at most ${MAX_PATCH_BYTES}`);
  return { files, errors };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  try {
    const result = checkStaged({
      raw: git('diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev'),
      numstat: git('diff', '--cached', '--numstat', '-z', '--no-renames'),
      workingDirectory: process.env.WORKING_DIRECTORY || '.',
      patchBytes: process.env.PATCH_FILE ? statSync(process.env.PATCH_FILE).size : 0,
    });
    for (const e of result.errors) console.error(`::error::autofix refused: ${escapeData(e)}`);
    if (!result.errors.length) for (const f of result.files) console.log(f);
    endWith(result.errors.length ? 1 : 0);
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
