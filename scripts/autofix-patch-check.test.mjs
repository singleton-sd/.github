import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_PATCH_BYTES, checkStaged } from './autofix-patch-check.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'autofix-patch-check.mjs');

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'autofix-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  mkdirSync(path.join(dir, 'apps/api/src'), { recursive: true });
  mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(path.join(dir, 'apps/api/src/a.js'), 'const a = "x"\n');
  writeFileSync(path.join(dir, 'apps/api/run.sh'), 'echo hi\n');
  writeFileSync(path.join(dir, 'root.js'), 'x\n');
  writeFileSync(path.join(dir, '.github/workflows/ci.yml'), 'on: push\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { dir, git };
}

function run(dir, env = {}) {
  try {
    const out = execFileSync('node', [SCRIPT], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out, err: '' };
  } catch (e) {
    return { code: e.status, out: e.stdout, err: e.stderr };
  }
}

test('content changes and new files under working_directory pass', () => {
  const { dir, git } = repo();
  writeFileSync(path.join(dir, 'apps/api/src/a.js'), "const a = 'x';\n");
  writeFileSync(path.join(dir, 'apps/api/src/new.js'), 'export {};\n');
  git('add', '-A');
  const r = run(dir, { WORKING_DIRECTORY: 'apps/api' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split('\n').sort(), ['apps/api/src/a.js', 'apps/api/src/new.js']);
  rmSync(dir, { recursive: true, force: true });
});

test('refuses .github, outside working_directory, deletes, mode changes, symlinks and binaries', () => {
  const cases = [
    ['.github', (d) => writeFileSync(path.join(d, '.github/workflows/ci.yml'), 'on: [push]\n'), '.', /\.github/],
    ['gitattributes', (d) => writeFileSync(path.join(d, '.gitattributes'), '* text\n'), '.', /git control/],
    ['outside', (d) => writeFileSync(path.join(d, 'root.js'), 'y\n'), 'apps/api', /outside working_directory/],
    ['delete', (d) => rmSync(path.join(d, 'root.js')), '.', /status D/],
    ['mode', (d) => chmodSync(path.join(d, 'apps/api/run.sh'), 0o755), '.', /mode change/],
    ['symlink', (d) => symlinkSync('/etc/passwd', path.join(d, 'link')), '.', /mode 120000/],
    ['binary', (d) => writeFileSync(path.join(d, 'bin.dat'), Buffer.from([0, 1, 2, 0, 255])), '.', /binary/],
  ];
  for (const [name, change, wd, re] of cases) {
    const { dir, git } = repo();
    change(dir);
    git('add', '-A');
    const r = run(dir, { WORKING_DIRECTORY: wd });
    assert.equal(r.code, 1, `${name} should fail`);
    assert.match(r.err, re, name);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('size limits', () => {
  assert.match(checkStaged({ raw: '', numstat: '', patchBytes: MAX_PATCH_BYTES + 1 }).errors.join(), /bytes/);
  const raw = Array.from({ length: 501 }, (_, i) => `:000000 100644 ${'0'.repeat(40)} ${'1'.repeat(40)} A\0f${i}\0`).join('');
  assert.match(checkStaged({ raw, numstat: '' }).errors.join(), /at most 500/);
  assert.deepEqual(checkStaged({ raw: '', numstat: '' }), { files: [], errors: [] });
});
