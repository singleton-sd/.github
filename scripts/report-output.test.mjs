// A long report arrives whole when the log is read slowly, and a reader that
// stops early does not change the exit code (.github#487).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MIN = 200 * 1024;
const jobs = (n, body) => Array.from({ length: n }, (_, i) => `  j${i}_${'n'.repeat(80)}:\n${body}`).join('');

function workflows(dir, text) {
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), text);
}

// Each makes a folder whose report is longer than MIN, and returns the arguments.
const REPORTS = {
  'check-node-setup.mjs': (dir) => {
    workflows(dir, `on:\n  workflow_call: {}\njobs:\n${jobs(1200, '    runs-on: x\n    steps:\n      - run: node a.js\n      - uses: actions/setup-node@v4\n')}`);
    return ['--root', dir];
  },
  'check-runner-policy.mjs': (dir) => {
    workflows(dir, `on: push\njobs:\n${jobs(1500, '    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n')}`);
    return ['--root', dir, '--repo', 'o/r', '--private', 'true'];
  },
  'lint-contract.mjs': (dir) => {
    workflows(dir, `on:\n  workflow_call: {}\npermissions: {}\njobs:\n${jobs(1000, '    runs-on: x\n    steps: []\n')}`);
    return [dir];
  },
  'summarize-actionlint.mjs': (dir) => {
    const found = Array.from({ length: 2500 }, (_, i) => ({ filepath: `${'f'.repeat(80)}${i}.yml`, line: i, kind: 'syntax-check' }));
    writeFileSync(join(dir, 'in.json'), JSON.stringify(found));
    return ['1', join(dir, 'in.json'), join(dir, 'result')];
  },
  'autofix-patch-check.mjs': (dir) => {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    mkdirSync(join(dir, '.github'));
    for (let i = 0; i < 1500; i += 1) writeFileSync(join(dir, '.github', `${'f'.repeat(80)}${i}`), '');
    git('add', '-A');
    return [];
  },
};

for (const [script, prepare] of Object.entries(REPORTS)) {
  test(`${script}: a long report arrives whole, also when it is read late`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'report-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const args = prepare(dir);
    const env = { ...process.env, WORKING_DIRECTORY: '.', PATCH_FILE: '' };
    const run = (after) => {
      const line = `{ "$0" "$@"; echo "rc=$?" >&3; } 3>&2 ${after}`;
      return spawnSync('bash', ['-c', line, process.execPath, join(HERE, script), ...args], { cwd: dir, env, encoding: 'utf8', maxBuffer: 2 ** 26 });
    };
    // Writes to a file never wait, so this is the full report.
    const full = run('> full.txt 2>&1');
    const report = readFileSync(join(dir, 'full.txt'), 'utf8');
    assert.ok(report.length > MIN, `the report has ${report.length} characters`);
    const late = run('2>&1 | { sleep 2; cat; }');
    assert.ok(late.stdout === report, `${late.stdout.length} of ${report.length} characters arrived`);
    // These two exit 0: warnings only, and a result passed on in a file.
    const code = `rc=${['check-runner-policy.mjs', 'summarize-actionlint.mjs'].includes(script) ? 0 : 1}\n`;
    assert.equal(full.stderr, code);
    assert.equal(late.stderr, code);
    assert.equal(run('2>&1 | head -n 1').stderr, code);
  });
}

test('check-compile-cache and summarize-gitleaks: the same for their short output', { skip: !existsSync('/dev/full') && 'no /dev/full' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'in.json'), '[]');
  for (const args of [['check-compile-cache.mjs'], ['summarize-gitleaks.mjs', '0', join(dir, 'in.json'), join(dir, 'result')]]) {
    const run = (after) => spawnSync('bash', ['-c', `"$0" "$@" ${after}`, process.execPath, join(HERE, args[0]), ...args.slice(1)], { encoding: 'utf8' });
    assert.equal(run('').status, 0, args[0]);
    const full = run('> /dev/full');
    assert.deepEqual([full.status, full.stderr], [1, '::error::the output could not be written (ENOSPC)\n'], args[0]);
  }
});

test('output that cannot be written fails the script, and a failure keeps its code', { skip: !existsSync('/dev/full') && 'no /dev/full' }, () => {
  const run = (code, line) =>
    spawnSync('bash', ['-c', `"$0" --input-type=module -e "$1" ${line}`, process.execPath, `import { endWith } from ${JSON.stringify(join(HERE, 'end-with.mjs'))}; console.log('x'); console.error('y'); endWith(${code});`], { encoding: 'utf8' });
  for (const [code, want] of [[0, 1], [1, 1], [2, 2]]) {
    const out = run(code, '> /dev/full');
    assert.deepEqual([out.status, out.stderr], [want, 'y\n::error::the output could not be written (ENOSPC)\n']);
    const err = run(code, '2> /dev/full');
    assert.deepEqual([err.status, err.stdout, err.stderr], [want, 'x\n', '']);
    assert.equal(run(code, '> /dev/full 2>&1').status, want);
    assert.equal(run(code, '').status, code);
  }
});
