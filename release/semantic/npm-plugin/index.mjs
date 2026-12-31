// Stands in for @semantic-release/npm (.github#472). semantic-release 25
// depends on that package, which brings a whole npm with bundled packages
// that nobody can update on their own. release-version.yml only ever used it
// to write the version (npmPublish: false), so that is all this does. The
// "overrides" in ../package.json put it in the original's place.
//
// Same command as the original's prepare step, with the npm on PATH. It does
// not look in the caller's node_modules/.bin, as the original did, and npm
// gets only the environment semantic-release was given.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = ({ pkgRoot }, { cwd }) => resolve(cwd, pkgRoot || '.');

/** Fail before anything is written when there is no package.json to bump. */
export function verifyConditions(pluginConfig, context) {
  if (pluginConfig.npmPublish !== false) throw new Error('This plugin never publishes: set npmPublish: false.');
  const file = join(root(pluginConfig, context), 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${file} (${error.code ?? 'not valid JSON'}). Set bump_package_json: false for a repo without one.`);
  }
  if (typeof pkg?.name !== 'string' || !pkg.name) throw new Error(`${file} has no "name".`);
}

export async function prepare(pluginConfig, context) {
  const { env, stdout, stderr, logger, nextRelease } = context;
  const cwd = root(pluginConfig, context);
  logger.log('Write version %s to package.json in %s', nextRelease.version, cwd);
  // An empty user config: no user npmrc applies. npm's global one still does.
  const dir = mkdtempSync(join(tmpdir(), 'npm-version-'));
  try {
    await new Promise((done, fail) => {
      const args = ['version', nextRelease.version, '--userconfig', join(dir, '.npmrc'), '--no-git-tag-version', '--allow-same-version', '--no-update-notifier'];
      const child = spawn('npm', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.pipe(stdout, { end: false });
      child.stderr.pipe(stderr, { end: false });
      // Also in the error, which run.mjs puts in the annotation.
      let said = '';
      child.stderr.setEncoding('utf8').on('data', (text) => (said = (said + text).slice(-2000)));
      child.on('error', fail);
      child.on('close', (code, signal) => (code === 0 ? done() : fail(new Error(`npm version failed (${signal ?? `exit code ${code}`}).\n${said.trim()}`.trim()))));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
