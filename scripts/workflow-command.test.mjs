// .github#246: scripts/*.mjs encode inputs, env values and file content in
// ::error::, ::warning:: and ::notice:: lines (% as %25, CR as %0D, LF as
// %0A), so a CR or LF cannot end the message and start another command.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main as nodeSetupMain } from './check-node-setup.mjs';
import { errorText, escapeData, escapeProperty, printable, runnerCommands, withCommandsStopped } from './workflow-command.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..');
const BAD = 'x\r\n::stop-commands::y%';
const ENCODED = 'x%0D%0A::stop-commands::y%25';
const tmp = () => mkdtempSync(join(tmpdir(), 'wf-cmd-'));

/** One `<command>` line holds the encoded value; no line starts a raw ::stop-commands::. */
function assertEncoded(log, command, encoded = ENCODED) {
  assertNoRaw(log);
  const lines = log.split(/\r\n|\r|\n/);
  assert.ok(lines.some((l) => l.startsWith(command) && l.includes(encoded)), `no encoded ${command} line in:\n${log}`);
}

/** No line of the log starts a raw ::stop-commands:: command. */
function assertNoRaw(log) {
  for (const line of log.split(/\r\n|\r|\n/)) assert.ok(!line.trimStart().startsWith('::stop-commands::'), `raw command line in:\n${log}`);
}

function run(script, args, { env = {}, cwd = tmp(), input } = {}) {
  const r = spawnSync(process.execPath, [join(HERE, script), ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  return { status: r.status, log: r.stdout + r.stderr };
}

test('escapeData, escapeProperty, errorText and printable', () => {
  assert.equal(escapeData(BAD), ENCODED);
  assert.equal(escapeData('100%0A'), '100%250A');
  assert.equal(escapeData(7), '7');
  assert.equal(escapeProperty('a:b,c%\n'), 'a%3Ab%2Cc%25%0A');
  assert.equal(errorText(new Error('boom')), 'boom');
  assert.equal(errorText('plain'), 'plain');
  assert.equal(printable('a\r\nb\u007f'), 'a\\u000d\\u000ab\\u007f');
  // .github#299: the legacy ##[name] form counts anywhere in a line, and a
  // leading :: at the start of one.
  assert.equal(printable('a ##[add-mask]b ##[x'), 'a #\\u0023[add-mask]b #\\u0023[x');
  assert.equal(printable('::warning::x'), ':\\u003awarning::x');
  assert.equal(printable('  ::x'), '  :\\u003ax');
  assert.equal(printable('a::b'), 'a::b');
  assert.deepEqual(runnerCommands(printable('x ##[add-mask]y\n::set-output name=a::b\r##[error]z')), []);
});

test('runnerCommands reads both command forms and stop-commands, as the runner does', () => {
  assert.deepEqual(runnerCommands('::error::a\r\n  ::warning file=a:b::c\rtext ##[add-mask]x\n::bad'), ['error', 'warning', 'add-mask']);
  assert.deepEqual(runnerCommands('::stop-commands::t1\n::error::x\n##[t2]\n::t1::\n::notice::y'), ['stop-commands', 'resume', 'notice']);
  assert.deepEqual(runnerCommands('##[stop-commands]t\n::error::x\nx ##[t]'), ['stop-commands', 'resume']);
  assert.deepEqual(runnerCommands('a::error::x\n#[error]y'), []);
});

test('withCommandsStopped: a fresh token, and the resume line even on a throw or a rejection (.github#247)', async () => {
  const lines = [];
  const write = (line) => lines.push(line);
  assert.equal(withCommandsStopped(write, () => 'sync'), 'sync');
  assert.throws(() => withCommandsStopped(write, () => { throw new Error('boom'); }), /boom/);
  await assert.rejects(withCommandsStopped(write, async () => { throw new Error('later'); }), /later/);
  assert.equal(await withCommandsStopped(write, async () => 'async'), 'async');
  assert.equal(lines.length, 8);
  const tokens = [];
  for (let i = 0; i < 8; i += 2) {
    const [, token] = /^::stop-commands::([0-9a-f]{32})\n$/.exec(lines[i]);
    assert.equal(lines[i + 1], `::${token}::\n`);
    tokens.push(token);
  }
  assert.equal(new Set(tokens).size, 4);
});

test('autofix-plan: working_directory and ci_workflow', () => {
  for (const env of [{ WORKING_DIRECTORY: BAD }, { CI_WORKFLOW: BAD }]) {
    const r = run('autofix-plan.mjs', ['gate'], { env });
    assert.equal(r.status, 1);
    assertEncoded(r.log, '::error::Invalid ');
  }
});

test('autofix-plan dispatch: the ci_workflow path in the notice and GITHUB_OUTPUT (.github#264)', () => {
  const out = join(tmp(), 'out');
  writeFileSync(out, '');
  let r = run('autofix-plan.mjs', ['dispatch'], { env: { CI_WORKFLOW_PATH: `/nope/${BAD}.yml`, GITHUB_OUTPUT: out } });
  assert.equal(r.status, 1);
  assertNoRaw(r.log);
  assert.match(r.log, /^::error::ci_workflow path "\/nope\/x\\r\\n::stop-commands::y%25\.yml" holds a CR or LF\.$/m);
  assert.equal(readFileSync(out, 'utf8'), '', 'nothing written to GITHUB_OUTPUT');
  r = run('autofix-plan.mjs', ['dispatch'], { env: { CI_WORKFLOW_PATH: '/nope/100%.yml', GITHUB_OUTPUT: out } });
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /^::notice::autofix skipped: 100%25\.yml is not on this branch/m);
});

test('autofix-patch-check: working_directory in a refusal', () => {
  const dir = tmp();
  execFileSync('git', ['init', '--quiet', dir]);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', dir, 'add', 'a.txt']);
  const r = run('autofix-patch-check.mjs', [], { cwd: dir, env: { WORKING_DIRECTORY: BAD } });
  assert.equal(r.status, 1);
  assertEncoded(r.log, '::error::autofix refused: a.txt: outside working_directory ');
});

test('assets-publish plan: working_directory', () => {
  const r = run('assets-publish.mjs', ['plan'], { env: { WORKING_DIRECTORY: BAD, GITHUB_REPOSITORY: 'o/r' } });
  assert.equal(r.status, 1);
  assertEncoded(r.log, '::error::');
});

test('pages-deploy-app-plan: production_branch', () => {
  const r = run('pages-deploy-app-plan.mjs', [], { env: { PROJECTS: 'site=dist', PRODUCTION_BRANCH: BAD } });
  assert.equal(r.status, 1);
  assertEncoded(r.log, '::error::Invalid production_branch ');
});

test('lib-release plan: tag_prefix, resume_tag and a package name in the dry_run warning', () => {
  let r = run('lib-release.mjs', ['plan'], { env: { DRY_RUN: 'true', TAG_PREFIX: BAD } });
  assert.equal(r.status, 1);
  assertEncoded(r.log, '::error::Invalid tag_prefix ');
  r = run('lib-release.mjs', ['plan'], { env: { DRY_RUN: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', RESUME_TAG: BAD } });
  assert.equal(r.status, 1);
  assertEncoded(r.log, '::error::resume_tag ');

  const dir = tmp();
  mkdirSync(join(dir, 'pkg'));
  writeFileSync(join(dir, 'pkg', 'package.json'), JSON.stringify({ name: `@singleton-sd/${BAD}`, version: '0.1.0' }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '--quiet');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'fix: x');
  // An npm that cannot reach the registry: dry_run warns and goes on.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "npm error code ETIMEDOUT" >&2\nexit 1\n', { mode: 0o755 });
  r = run('lib-release.mjs', ['plan'], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, DRY_RUN: 'true', PACKAGES: 'pkg', DERIVED_INCREMENT: 'patch' },
  });
  assertEncoded(r.log, '::warning::dry_run: could not look up @singleton-sd/');
  // Already on the registry with no record: the plan lines name it, printable.
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho sha512-${'a'.repeat(86)}==\n`, { mode: 0o755 });
  r = run('lib-release.mjs', ['plan'], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, DRY_RUN: 'true', PACKAGES: 'pkg', DERIVED_INCREMENT: 'patch' },
  });
  assert.equal(r.status, 0, r.log);
  assertNoRaw(r.log);
  assert.match(r.log, /^Package @singleton-sd\/x\\u000d\\u000a::stop-commands::y%@0\.1\.0 is already on the registry with no record/m);
});

test('lib-publish-storybook-latest: TAG in the error and in the OK line', async () => {
  const server = createServer((req, res) => res.end('[]'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const storybook = async (env) => {
    const child = spawn(process.execPath, [join(HERE, 'lib-publish-storybook-latest.mjs')], {
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GH_TOKEN: 'fake',
        ...env,
      },
    });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    return { status: await new Promise((resolve) => child.on('close', resolve)), log };
  };
  try {
    let r = await storybook({ TAG: BAD });
    assert.equal(r.status, 1);
    assertEncoded(r.log, "::error::TAG '");
    // TAG_PREFIX gets lib-release's check (.github#261), so a matching TAG
    // with a newline never gets this far; the refusal is encoded.
    r = await storybook({ TAG_PREFIX: BAD, TAG: `${BAD}1.0.0` });
    assert.equal(r.status, 1, r.log);
    assertEncoded(r.log, "::error::Invalid tag_prefix '");
    r = await storybook({ TAG: 'v1.0.0' });
    assert.equal(r.status, 0, r.log);
    assert.match(r.log, /^OK v1\.0\.0 is the newest release/m);
  } finally {
    server.close();
  }
});

test('check-runner-policy: a job id from the caller workflow', () => {
  const root = tmp();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', 'ci.yml'),
    `on: push\njobs:\n  ${JSON.stringify(BAD)}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`,
  );
  let r = run('check-runner-policy.mjs', ['--root', root, '--repo', 'o/r', '--private', 'true']);
  assertEncoded(r.log, '::warning::.github/workflows/ci.yml: job ');
  // Allow-listed: the OK line names the job, printable.
  const allowlist = join(root, 'allow.json');
  writeFileSync(allowlist, JSON.stringify({ jobs: [{ repo: 'o/r', workflow: 'ci.yml', job: BAD, reason: 'test' }] }));
  r = run('check-runner-policy.mjs', ['--root', root, '--repo', 'o/r', '--private', 'true', '--allowlist', allowlist]);
  assertNoRaw(r.log);
  assert.match(r.log, /^OK \.github\/workflows\/ci\.yml: job x\\u000d\\u000a::stop-commands::y% /m);
  // An argument error quotes the argument, printable.
  r = run('check-runner-policy.mjs', [BAD]);
  assert.equal(r.status, 2);
  assertNoRaw(r.log);
  assert.match(r.log, /^runner-policy: unknown or incomplete argument: x\\u000d\\u000a::stop-commands::y%$/m);
});

test('check-caller-contract: a finding from the caller workflow, and its plain copy', () => {
  const root = tmp();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', 'ci.yml'),
    `on: push\npermissions: {}\njobs:\n  j:\n    permissions: {}\n    uses: ${JSON.stringify(`someone/else/.github/workflows/x.yml@${BAD}`)}\n`,
  );
  const r = run('check-caller-contract.mjs', ['--root', root]);
  assertEncoded(r.log, '::error::.github/workflows/ci.yml: third-party action pinned by tag or branch: ');
  assert.match(r.log, /^\S.*x\\u000d\\u000a::stop-commands::y%/m, 'the plain copy is printable');
});

test('check-caller-contract: a warning that names the file, and its plain copy', () => {
  const root = tmp();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', `${BAD}.yml`),
    `on: push\npermissions: {}\njobs:\n  j:\n    permissions: {}\n    runs-on: x\n    steps:\n      - uses: azure/login@${'a'.repeat(40)}\n`,
  );
  const r = run('check-caller-contract.mjs', ['--root', root, '--enforce-banned-steps', 'false']);
  assertEncoded(r.log, '::warning::.github/workflows/');
  assert.match(r.log, /^\.github\/workflows\/x\\u000d\\u000a::stop-commands::y%\.yml: banned step /m, 'the plain copy is printable');
});

test('check-caller-contract: a ##[add-mask] file name runs no command in the plain copy (.github#299)', () => {
  const root = tmp();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', 'a ##[add-mask]b.yml'),
    `on: push\npermissions: {}\njobs:\n  j:\n    permissions: {}\n    runs-on: x\n    steps:\n      - uses: azure/login@${'a'.repeat(40)}\n`,
  );
  const r = run('check-caller-contract.mjs', ['--root', root, '--enforce-banned-steps', 'false']);
  assert.deepEqual(runnerCommands(r.log), ['warning'], r.log);
  assert.match(r.log, /^\.github\/workflows\/a #\\u0023\[add-mask\]b\.yml: banned step /m);
});

test('lint-contract: an error naming file content, and its plain copy', () => {
  const root = tmp();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'workflows', 'x.yml'),
    `on:\n  workflow_call: {}\npermissions: {}\njobs:\n  ${JSON.stringify(BAD)}:\n    runs-on: x\n    steps: []\n`,
  );
  const r = run('lint-contract.mjs', [root]);
  assert.equal(r.status, 1);
  assertEncoded(r.log, "::error::.github/workflows/x.yml: job '");
  assert.match(r.log, /^\S.*x\\u000d\\u000a::stop-commands::y%/m, 'the plain copy is printable');
});

test('app-config-apply: a value with a newline in the audit line', () => {
  const r = run('app-config-apply.mjs', [], {
    input: JSON.stringify([{ key: 'PUBLIC_A', value: 'a\n::add-mask::x', label: null }]),
    env: { APP_CONFIG_KEY_PREFIXES: 'PUBLIC_', GITHUB_ENV: join(tmp(), 'env') },
  });
  assert.equal(r.status, 0, r.log);
  for (const line of r.log.split(/\r\n|\r|\n/)) assert.ok(!line.trimStart().startsWith('::add-mask::'), r.log);
  assert.match(r.log, /^appconfig key=PUBLIC_A label=\S* value=a\\u000a::add-mask::x /m);
});

test('app-config-apply: the snapshot name in the empty-prefix warning', () => {
  const r = run('app-config-apply.mjs', [], {
    input: JSON.stringify([{ key: 'leasemate:PUBLIC_A', value: '1', label: null }]),
    env: {
      APP_CONFIG_KEY_PREFIXES: 'PUBLIC_',
      APP_CONFIG_APP_PREFIX: 'leasemate,other',
      APP_CONFIG_SNAPSHOT: 'snap%',
      GITHUB_ENV: join(tmp(), 'env'),
    },
  });
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /^::warning::No unlabeled key under other: in snapshot "snap%25";/m);
});

test('check-node-setup: a step name in the followed-ref warning and the FAIL line', (t) => {
  const dir = tmp();
  const file = join(dir, 'w.yml');
  writeFileSync(
    file,
    `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - name: ${JSON.stringify(BAD)}\n        run: bash .github-workflows-src/scripts/npm-publish.sh\n`,
  );
  const logged = [];
  t.mock.method(console, 'log', (line) => logged.push(String(line)));
  assert.equal(nodeSetupMain(['--root', ROOT, file]), 0);
  assertEncoded(logged.join('\n'), '::warning file=');
  // A direct hit fails: the FAIL line is printable.
  writeFileSync(file, `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - name: ${JSON.stringify(BAD)}\n        run: npm ci\n`);
  logged.length = 0;
  assert.equal(nodeSetupMain(['--root', ROOT, file]), 1);
  assertNoRaw(logged.join('\n'));
  assert.match(logged.join('\n'), /^FAIL .*step "x\\u000d\\u000a::stop-commands::y%" runs npm/m);
  // A file that is not YAML: the parse error names the file, printable.
  const broken = join(dir, `${BAD}.yml`);
  writeFileSync(broken, 'on: [\n');
  const errors = [];
  t.mock.method(console, 'error', (line) => errors.push(String(line)));
  assert.equal(nodeSetupMain(['--root', dir, broken]), 2);
  assertNoRaw(errors.join('\n'));
  assert.match(errors.join('\n'), /^check-node-setup: x\\u000d\\u000a::stop-commands::y%\.yml: YAML parse error/m);
});
