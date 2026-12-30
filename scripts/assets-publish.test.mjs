import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveName, compareVersions, newestSnapshot, plan, sameTree, syncPages, tarballName, verify } from './assets-publish.mjs';
import { runnerCommands } from './workflow-command.mjs';
import { evalGroup, foldedGroup } from './concurrency-expr.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const tmp = () => mkdtempSync(join(tmpdir(), 'assets-publish-'));

function repo({ version = '0.3.0', subject = 'chore(release): v0.3.0 [skip ci]', pkg = {} } = {}) {
  const dir = tmp();
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'config', 'user.name', 'fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@singleton-sd/demo-assets', version, ...pkg }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', subject);
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

test('file names follow npm pack and the repository name', () => {
  assert.equal(tarballName('@singleton-sd/leasemate-assets', '0.3.0'), 'singleton-sd-leasemate-assets-0.3.0.tgz');
  assert.equal(tarballName('plain', '1.0.0'), 'plain-1.0.0.tgz');
  assert.equal(archiveName('singleton-sd/leasemate-assets', '0.3.0'), 'leasemate-assets-0.3.0.tar.gz');
});

test('plan accepts release-version commit for the tag', () => {
  const out = plan({ cwd: repo(), tag: 'v0.3.0', repository: 'singleton-sd/demo-assets' });
  assert.deepEqual(out, {
    name: '@singleton-sd/demo-assets',
    version: '0.3.0',
    tarball: 'singleton-sd-demo-assets-0.3.0.tgz',
    archive: 'demo-assets-0.3.0.tar.gz',
  });
});

test('plan refuses a tag that is not v<package.json version>', () => {
  assert.throws(() => plan({ cwd: repo(), tag: 'v0.3.1', repository: 'o/r' }), /not v0\.3\.0/);
  assert.throws(() => plan({ cwd: repo(), tag: '', repository: 'o/r' }), /not v0\.3\.0/);
});

test('plan refuses a commit that is not the release commit', () => {
  assert.throws(() => plan({ cwd: repo({ subject: 'feat: x' }), tag: 'v0.3.0', repository: 'o/r' }), /not release-version's commit/);
});

test('plan refuses a commit that is not on the default branch', () => {
  const dir = repo();
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'chore: other');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'checkout', '--quiet', '--detach', 'HEAD~1');
  // HEAD~1 is an ancestor of main: fine.
  assert.equal(plan({ cwd: dir, tag: 'v0.3.0', repository: 'o/r' }).version, '0.3.0');
  git(dir, 'checkout', '--quiet', '-b', 'side');
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', 'chore(release): v0.3.0 [skip ci]');
  assert.throws(() => plan({ cwd: dir, tag: 'v0.3.0', repository: 'o/r' }), /not on main/);
});

test('dry run skips the tag checks but still checks package.json', () => {
  assert.equal(plan({ cwd: repo({ subject: 'feat: x' }), dryRun: true, repository: 'o/r' }).version, '0.3.0');
  assert.throws(() => plan({ cwd: repo({ pkg: { private: true } }), dryRun: true, repository: 'o/r' }), /private/);
  assert.throws(() => plan({ cwd: repo({ version: '1.0.0-beta.1' }), dryRun: true, repository: 'o/r' }), /stable/);
  assert.throws(() => plan({ cwd: repo(), packageDir: '../x', dryRun: true, repository: 'o/r' }), /inside the repository/);
  assert.throws(() => plan({ cwd: repo(), packageDir: '/tmp', dryRun: true, repository: 'o/r' }), /inside the repository/);
});

function artifact({ name = '@singleton-sd/demo-assets', version = '0.3.0', extra = false, badSum = false, fields = {}, file = '' } = {}) {
  const dir = tmp();
  const pkgRoot = join(tmp(), 'package');
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name, version, ...fields }));
  if (file) {
    mkdirSync(join(pkgRoot, file, '..'), { recursive: true });
    writeFileSync(join(pkgRoot, file), 'x');
  }
  const tarball = tarballName('@singleton-sd/demo-assets', '0.3.0');
  execFileSync('tar', ['--format=ustar', '-czf', join(dir, tarball), '-C', join(pkgRoot, '..'), 'package']);
  mkdirSync(join(dir, 'site'));
  writeFileSync(join(dir, 'site', 'index.html'), 'hi');
  const archive = 'demo-assets-0.3.0.tar.gz';
  execFileSync('tar', ['-czf', join(dir, archive), '-C', join(dir, 'site'), '.']);
  const sum = createHash('sha256').update(readFileSync(join(dir, archive))).digest('hex');
  writeFileSync(join(dir, `${archive}.sha256`), `${badSum ? '0'.repeat(64) : sum}  ${archive}\n`);
  if (extra) writeFileSync(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=x');
  return { dir, name: '@singleton-sd/demo-assets', version: '0.3.0', tarball, archive };
}

test('verify accepts the exact artifact', () => {
  assert.equal(verify(artifact()), true);
});

test('verify refuses extra files, a wrong tarball and a bad checksum', () => {
  assert.throws(() => verify(artifact({ extra: true })), /Unexpected artifact contents/);
  assert.throws(() => verify(artifact({ version: '0.2.9' })), /not @singleton-sd\/demo-assets@0\.3\.0/);
  assert.throws(() => verify(artifact({ name: '@evil/x' })), /not @singleton-sd/);
  assert.throws(() => verify(artifact({ badSum: true })), /sha256 does not match/);
  assert.equal(verify(artifact({ file: 'assets/logo.svg' })), true);
  // .github#464: the same checks as the other publishers.
  for (const key of ['tag', 'dist', 'deprecated']) assert.throws(() => verify(artifact({ fields: { [key]: 'latest' } })), new RegExp(`top-level "${key}"`));
  const config = (publishConfig) => verify(artifact({ fields: { publishConfig } }));
  assert.equal(config({ access: 'public' }), true);
  for (const registry of ['https://registry.npmjs.org/', 'https://npm.pkg.github.com']) assert.equal(config({ registry }), true);
  assert.throws(() => config({ registry: 'https://example.test/' }), /publishConfig\.registry must be/);
  for (const registry of [['https://registry.npmjs.org'], null]) assert.throws(() => config({ registry }), /publishConfig\.registry must be a string/);
  assert.throws(() => config({ tag: 'beta' }), /sets publishConfig\.tag/);
  assert.throws(() => config({ tag: ['beta'] }), /publishConfig\.tag must be a string/);
  assert.throws(() => config({ '@singleton-sd:registry': 'https://example.test/' }), /is not allowed/);
  assert.throws(() => verify(artifact({ file: '.git/HEAD' })), /is in a \.git folder/);
  assert.throws(() => verify({ ...artifact(), tarball: 'other.tgz' }), /is not singleton-sd-demo-assets/);
});

function site() {
  const dir = tmp();
  git(dir, 'init', '--quiet');
  mkdirSync(join(dir, 'releases', '0.2.0'), { recursive: true });
  writeFileSync(join(dir, 'releases', '0.2.0', 'index.html'), 'old');
  writeFileSync(join(dir, 'CNAME'), 'assets.example.com');
  writeFileSync(join(dir, 'stale.svg'), 'x');
  return dir;
}

function dist(content = 'new') {
  const dir = tmp();
  mkdirSync(join(dir, 'svg'));
  writeFileSync(join(dir, 'index.html'), content);
  writeFileSync(join(dir, 'svg', 'logo.svg'), '<svg/>');
  return dir;
}

test('sync-pages replaces the root, keeps releases and CNAME, adds the snapshot', () => {
  const s = site();
  const d = dist();
  assert.deepEqual(syncPages({ site: s, dist: d, version: '0.3.0' }), { snapshot: 'added', root: 'replaced' });
  assert.equal(existsSync(join(s, 'stale.svg')), false);
  assert.equal(readFileSync(join(s, 'index.html'), 'utf8'), 'new');
  assert.equal(readFileSync(join(s, 'CNAME'), 'utf8'), 'assets.example.com');
  assert.equal(readFileSync(join(s, 'releases', '0.2.0', 'index.html'), 'utf8'), 'old');
  assert.ok(sameTree(join(s, 'releases', '0.3.0'), d));
  assert.ok(existsSync(join(s, '.nojekyll')));
  assert.ok(existsSync(join(s, '.git')));
});

test('a CNAME in the catalog replaces the root CNAME', () => {
  const s = site();
  const d = dist();
  writeFileSync(join(d, 'CNAME'), 'assets.new.example.com\n');
  syncPages({ site: s, dist: d, version: '0.3.0' });
  assert.equal(readFileSync(join(s, 'CNAME'), 'utf8'), 'assets.new.example.com\n');
  assert.ok(sameTree(join(s, 'releases', '0.3.0'), d));
});

test('an identical snapshot is a no-op; a different one fails and changes nothing', () => {
  const s = site();
  syncPages({ site: s, dist: dist(), version: '0.3.0' });
  assert.deepEqual(syncPages({ site: s, dist: dist(), version: '0.3.0' }), { snapshot: 'unchanged', root: 'replaced' });
  writeFileSync(join(s, 'marker'), 'keep');
  assert.throws(() => syncPages({ site: s, dist: dist('changed'), version: '0.3.0' }), /immutable/);
  assert.equal(readFileSync(join(s, 'marker'), 'utf8'), 'keep');
});

test('an older version than the newest snapshot adds its snapshot and keeps the root (#188)', () => {
  const s = site();
  syncPages({ site: s, dist: dist('newest'), version: '0.10.0' });
  // An older run's pages job re-run after 0.10.0 published (10 > 9 numerically).
  const old = dist('older');
  assert.deepEqual(syncPages({ site: s, dist: old, version: '0.9.1' }), { snapshot: 'added', root: 'kept' });
  assert.equal(readFileSync(join(s, 'index.html'), 'utf8'), 'newest');
  assert.ok(sameTree(join(s, 'releases', '0.9.1'), old));
  assert.equal(readFileSync(join(s, 'releases', '0.10.0', 'index.html'), 'utf8'), 'newest');
  // Re-running it again changes nothing.
  assert.deepEqual(syncPages({ site: s, dist: dist('older'), version: '0.9.1' }), { snapshot: 'unchanged', root: 'kept' });
  assert.equal(readFileSync(join(s, 'index.html'), 'utf8'), 'newest');
  // A newer release still takes the root.
  assert.deepEqual(syncPages({ site: s, dist: dist('next'), version: '0.10.1' }), { snapshot: 'added', root: 'replaced' });
  assert.equal(readFileSync(join(s, 'index.html'), 'utf8'), 'next');
});

test('newestSnapshot compares X.Y.Z numerically and ignores other names', () => {
  const s = site();
  for (const v of ['0.9.0', '0.10.0', '1.0.0-rc.1', 'latest']) mkdirSync(join(s, 'releases', v), { recursive: true });
  writeFileSync(join(s, 'releases', '2.0.0'), 'a file, not a snapshot');
  assert.equal(newestSnapshot(s), '0.10.0');
  assert.equal(newestSnapshot(tmp()), '');
  assert.ok(compareVersions('1.2.10', '1.2.9') > 0);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
});

test('pages runs queue: none is dropped or cancelled while another publishes (#188)', () => {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  const pages = wf.slice(wf.indexOf('\n  pages:\n'));
  // Without queue: max GitHub keeps only the newest waiting run per group, so
  // the middle one of three back-to-back releases would lose its snapshot.
  assert.match(
    pages,
    /\n {4}concurrency:\n {6}group: assets-pages-\$\{\{ github\.repository \}\}\n {6}cancel-in-progress: false\n {6}queue: max\n/,
  );
});

test('npm publishes queue, one per repository, apart from pages (#188)', () => {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  const npm = wf.slice(wf.indexOf('\n  npm:\n'), wf.indexOf('\n  pages:\n'));
  assert.match(
    npm,
    /\n {4}concurrency:\n {6}group: assets-npm-\$\{\{ github\.repository \}\}\n {6}cancel-in-progress: false\n {6}queue: max\n/,
  );
});

test('only the npm job runs in a GitHub environment, named npm (engineering#571)', () => {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  const body = wf.slice(wf.indexOf('\njobs:\n') + '\njobs:\n'.length);
  // Job keys sit at two spaces; split the jobs block on them.
  const jobs = {};
  for (const chunk of body.split(/\n(?= {2}[A-Za-z0-9_-]+:\n)/)) {
    const key = chunk.match(/^ {2}([A-Za-z0-9_-]+):\n/);
    if (key) jobs[key[1]] = chunk;
  }
  assert.deepEqual(Object.keys(jobs).sort(), ['build', 'npm', 'pages']);
  const envs = (job) => [...jobs[job].matchAll(/^ {4}environment:(.*)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(envs('npm'), ['npm']);
  // pages keeps its main-ref OIDC subject for the Azure federated credential.
  assert.deepEqual(envs('pages'), []);
  assert.deepEqual(envs('build'), []);
  // No environment anywhere else (a nested or block form) either.
  assert.equal([...wf.matchAll(/^\s*environment:/gm)].length, 1);
});

test('npm never moves latest back to an older version (#188)', () => {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  // The decision itself is tested in scripts/npm-backport-tag.test.sh.
  assert.match(wf, /if ! latest="\$\(npm view "\$\{NAME\}" dist-tags\.latest --prefer-online 2>"\$\{view_err\}"\)"; then\n\s+grep -q E404 /);
  // The publish step runs in RUNNER_TEMP, so the tooling path must be absolute.
  const step = wf.slice(wf.indexOf('- name: Publish with Trusted Publishing'), wf.indexOf('\n  pages:\n'));
  assert.match(step, /working-directory: \$\{\{ runner\.temp \}\}/);
  assert.match(step, /tag="\$\(bash "\$\{GITHUB_WORKSPACE\}\/\.github-workflows-src\/scripts\/npm-backport-tag\.sh" "\$\{VERSION\}" "\$\{latest\}"\)" \|\| tag_rc=\$\?\n/);
  assert.doesNotMatch(step, /bash \.github-workflows-src\//, 'no relative tooling path in the RUNNER_TEMP step');
  assert.match(wf, /tag_args=\(--tag backport\)/);
  // Run through commands-stopped.mjs (.github#395).
  // Nothing may follow tag_args: the continuation line is only the failure.
  assert.match(
    wf,
    /commands-stopped\.mjs" \\\n\s+npm publish "\$\{TARBALL\}" --provenance --access public --ignore-scripts --registry https:\/\/registry\.npmjs\.org\/ "\$\{tag_args\[@\]\}" \\\n\s+\|\| fail_out "npm publish failed for /,
  );
});

// .github#230: run the publish step's script with a stub npm. `latest` is
// what the stub's `npm view <pkg> dist-tags.latest` prints; `viewErr` makes it
// fail with that stderr instead.
// `tagScript` replaces npm-backport-tag.sh with that bash text.
function runPublishStep({ version = '0.9.0', latest = '', viewErr = '', tagScript = '' } = {}) {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  const step = wf.slice(wf.indexOf('- name: Publish with Trusted Publishing'), wf.indexOf('\n  pages:\n'));
  const lines = step.split('\n');
  const body = lines.slice(lines.findIndex((l) => l.trim() === 'run: |') + 1);
  const script = body.map((l) => l.replace(/^ {10}/, '')).join('\n');
  const dir = tmp();
  const ws = join(dir, 'ws');
  mkdirSync(join(ws, '.github-workflows-src'), { recursive: true });
  if (tagScript) {
    const scripts = join(ws, '.github-workflows-src', 'scripts');
    mkdirSync(scripts);
    writeFileSync(join(scripts, 'npm-backport-tag.sh'), tagScript);
    // npm publish runs through commands-stopped.mjs (.github#395).
    for (const name of ['commands-stopped.mjs', 'workflow-command.mjs', 'run-directly.mjs']) {
      symlinkSync(new URL(name, import.meta.url).pathname, join(scripts, name));
    }
  } else {
    symlinkSync(new URL('.', import.meta.url).pathname, join(ws, '.github-workflows-src', 'scripts'));
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'latest'), latest);
  writeFileSync(join(dir, 'view-err'), viewErr);
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash
case "$1 \${2-}" in
  "--version ") echo 11.6.0 ;;
  "config get") case "$3" in registry) echo https://registry.npmjs.org/ ;; *) echo "${dir}/none" ;; esac ;;
  "view \${NAME}@\${VERSION}") echo "npm error code E404" >&2; exit 1 ;;
  "view \${NAME}")
    printf '%s\\n' "$*" >> "${dir}/view-args"
    if [ -s "${dir}/view-err" ]; then cat "${dir}/view-err" >&2; exit 1; fi
    cat "${dir}/latest" ;;
  "publish "*) printf '%s\\n' "$*" > "${dir}/published" ;;
  *) echo "unexpected npm $*" >&2; exit 99 ;;
esac
`, { mode: 0o755 });
  const tarball = join(dir, 'pkg.tgz');
  writeFileSync(tarball, 'tarball');
  writeFileSync(join(dir, 'out'), '');
  // spawnSync keeps stderr on success too: the log is both streams.
  const { status, stdout, stderr } = spawnSync('bash', ['-c', script], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      NAME: '@singleton-sd/demo-assets',
      VERSION: version,
      TARBALL: tarball,
      RUNNER_TEMP: dir,
      GITHUB_WORKSPACE: ws,
      GITHUB_OUTPUT: join(dir, 'out'),
    },
  });
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  return { status, log: stdout + stderr, published: read('published').trim(), output: read('out'), viewArgs: read('view-args') };
}

test('npm publish step: backport, newer and first publish (#188)', () => {
  let r = runPublishStep({ version: '0.9.0', latest: '0.10.0' });
  assert.equal(r.status, 0, r.log);
  assert.match(r.published, / --tag backport$/);
  assert.match(r.log, /::notice::npm latest is 0\.10\.0/);
  r = runPublishStep({ version: '0.11.0', latest: '0.10.0' });
  assert.equal(r.status, 0, r.log);
  assert.doesNotMatch(r.published, /--tag/);
  assert.match(r.output, /published=true/);
  r = runPublishStep({ version: '0.1.0', viewErr: 'npm error code E404\nnpm error 404 Not Found' });
  assert.equal(r.status, 0, r.log);
  assert.doesNotMatch(r.published, /--tag/);
  assert.doesNotMatch(r.log, /::warning::/);
});

test('npm publish step reads latest with --prefer-online (#230)', () => {
  const r = runPublishStep({ version: '0.11.0', latest: '0.10.0' });
  assert.equal(r.viewArgs.trim(), 'view @singleton-sd/demo-assets dist-tags.latest --prefer-online');
});

test('npm publish step: a latest that is not X.Y.Z warns and publishes with no backport tag (#230)', () => {
  for (const latest of ['1.0.0-rc.1', 'junk']) {
    const r = runPublishStep({ version: '0.9.0', latest });
    assert.equal(r.status, 0, r.log);
    assert.match(r.published, /^publish \S+pkg\.tgz --provenance --access public --ignore-scripts --registry https:\/\/registry\.npmjs\.org\/$/);
    assert.match(r.output, /published=true/);
    assert.ok(
      r.log.includes(
        `::warning::npm latest is '${latest}', not X.Y.Z; publishing 0.9.0 with no backport tag, so npm makes it latest. ` +
          'If a newer release should be latest, run: npm dist-tag add @singleton-sd/demo-assets@<version> latest\n',
      ),
      r.log,
    );
    assert.doesNotMatch(r.log, /::error::/);
  }
  // %, CR and LF in latest cannot end the warning and start another command.
  const r = runPublishStep({ version: '0.9.0', latest: 'a%b\rc\n::stop-commands::x' });
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /::warning::npm latest is 'a%25b%0Dc%0A::stop-commands::x', not X\.Y\.Z;/);
  // The only stop-commands line is the publish wrapper's own (.github#395).
  assert.doesNotMatch(r.log, /^::stop-commands::x$/m, 'no raw line from the step or the script');
  assert.deepEqual(
    runnerCommands(r.log).filter((name) => name !== 'remove-matcher'),
    ['warning', 'stop-commands', 'resume'],
    r.log,
  );
});

test('npm publish step: registry errors and other script failures still fail (#230)', () => {
  let r = runPublishStep({ version: '0.9.0', viewErr: 'npm error code ETIMEDOUT\nnpm error network timeout' });
  assert.notEqual(r.status, 0);
  assert.match(r.log, /::error::npm view @singleton-sd\/demo-assets dist-tags\.latest failed\./);
  assert.equal(r.published, '');
  assert.doesNotMatch(r.log, /::warning::/);
  // A VERSION that is not X.Y.Z (exit 1) fails, even against a non X.Y.Z latest.
  for (const latest of ['0.10.0', '1.0.0-rc.1']) {
    r = runPublishStep({ version: '1.0', latest });
    assert.notEqual(r.status, 0);
    assert.match(r.log, /::error::npm-backport-tag\.sh failed \(exit 1\)/);
    assert.equal(r.published, '');
    assert.doesNotMatch(r.log, /::warning::/);
  }
  // bash's own exit 2 (here a syntax error) without the marker fails too.
  r = runPublishStep({ version: '0.9.0', latest: '0.10.0', tagScript: 'if then\n' });
  assert.notEqual(r.status, 0);
  assert.match(r.log, /::error::npm-backport-tag\.sh failed \(exit 2\)/);
  assert.equal(r.published, '');
  assert.doesNotMatch(r.log, /::warning::/);
});

test('npm publish step: unexpected exit-0 output from npm-backport-tag.sh fails with no publish (#250)', () => {
  for (const out of ['latest', 'backport extra', 'next', 'latest-not-semver', 'backport\\nbackport']) {
    const r = runPublishStep({ version: '0.9.0', latest: '0.10.0', tagScript: `printf '%b\\n' '${out}'\nexit 0\n` });
    assert.notEqual(r.status, 0, `${out}: ${r.log}`);
    assert.ok(r.log.includes('::error::npm-backport-tag.sh printed an unexpected decision for 0.9.0.\n'), r.log);
    assert.equal(r.published, '', out);
    assert.doesNotMatch(r.output, /published=true/);
  }
  // Exit 0 with "backport" or nothing still publishes.
  let r = runPublishStep({ version: '0.9.0', latest: '0.10.0', tagScript: 'echo backport\n' });
  assert.equal(r.status, 0, r.log);
  assert.match(r.published, / --tag backport$/);
  r = runPublishStep({ version: '0.11.0', latest: '0.10.0', tagScript: 'exit 0\n' });
  assert.equal(r.status, 0, r.log);
  assert.doesNotMatch(r.published, /--tag/);
});

test('npm publish step: npm view error text is encoded, never raw lines (#251)', () => {
  const r = runPublishStep({ version: '0.9.0', viewErr: 'npm error code E500\r\n::stop-commands::y%\n::add-mask::z' });
  assert.notEqual(r.status, 0);
  assert.equal(r.published, '');
  assert.ok(
    r.log.includes(
      '::error::npm view @singleton-sd/demo-assets dist-tags.latest failed. Its error output: npm error code E500%0D%0A::stop-commands::y%25%0A::add-mask::z\n',
    ),
    r.log,
  );
  for (const line of r.log.split(/\r\n|\r|\n/)) assert.ok(!/^\s*::(stop-commands|add-mask)::/.test(line), r.log);
});

test('sync-pages refuses symlinks, reserved names and bad input', () => {
  const d = dist();
  symlinkSync('/etc/passwd', join(d, 'leak'));
  assert.throws(() => syncPages({ site: site(), dist: d, version: '0.3.0' }), /symlink/);
  const r = dist();
  mkdirSync(join(r, 'releases'));
  assert.throws(() => syncPages({ site: site(), dist: r, version: '0.3.0' }), /top-level 'releases'/);
  const g = dist();
  mkdirSync(join(g, '.git'));
  assert.throws(() => syncPages({ site: site(), dist: g, version: '0.3.0' }), /top-level '\.git'/);
  assert.throws(() => syncPages({ site: site(), dist: dist(), version: '../x' }), /not X\.Y\.Z/);
  assert.throws(() => syncPages({ site: tmp(), dist: dist(), version: '0.3.0' }), /not a git checkout/);
});

// .github#196: the documented caller builds the merged commit before
// release-version tags it, and its two assets-publish calls share one run.
function callerJobs() {
  const doc = readFileSync(new URL('../docs/assets.md', import.meta.url), 'utf8');
  const block = doc.split('### Caller')[1].split('```yaml\n')[1].split('```')[0];
  const jobs = {};
  let name = '';
  for (const line of block.split('\n').slice(block.split('\n').indexOf('jobs:') + 1)) {
    const m = /^ {2}([a-z][a-z0-9_-]*):$/.exec(line);
    if (m) jobs[(name = m[1])] = [];
    else if (name) jobs[name].push(line.trim());
  }
  return jobs;
}

test('docs caller: release needs the assets-build build and releases only its commit', () => {
  const jobs = callerJobs();
  assert.deepEqual(Object.keys(jobs), ['build', 'release', 'publish']);
  assert.ok(jobs.build.includes('uses: singleton-sd/.github/.github/workflows/assets-build.yml@v1'));
  assert.ok(!jobs.build.some((l) => l.startsWith('id-token')), 'the build needs contents: read only');
  assert.ok(jobs.release.includes('needs: build'));
  assert.ok(jobs.release.includes('source_sha: ${{ needs.build.outputs.source_sha }}'));
  // An if: (always(), !cancelled(), ...) could let release run after a failed build.
  assert.ok(!jobs.release.some((l) => l.startsWith('if:')), 'release must not carry an if:');
  assert.ok(jobs.publish.includes('needs: release'));
  // Workflow-level concurrency: the newest waiting run survives, so a later
  // build can't cancel the tip's waiting release (a job-level group could).
  const doc = readFileSync(new URL('../docs/assets.md', import.meta.url), 'utf8');
  const block = doc.split('### Caller')[1].split('```yaml\n')[1].split('```')[0];
  assert.match(block, /^concurrency:\n {2}group: >-\n(?: {4}.*\n)+ {2}cancel-in-progress: false\n/m);
  for (const [name, lines] of Object.entries(jobs)) {
    assert.ok(!lines.some((l) => l.startsWith('concurrency')), `no job-level concurrency on ${name}`);
  }
});

// The docs caller's workflow-level concurrency group, evaluated as GitHub
// does (scripts/concurrency-expr.mjs).
function callerGroup(github) {
  const doc = readFileSync(new URL('../docs/assets.md', import.meta.url), 'utf8');
  const block = doc.split('### Caller')[1].split('```yaml\n')[1].split('```')[0];
  return evalGroup(foldedGroup(block, 2), github);
}

test('docs caller: a planning milestone stays out of the release queue (#219)', () => {
  const ref = 'refs/heads/main';
  const queue = `release-version-${ref}`;
  const milestone = (title) => callerGroup({ event_name: 'milestone', run_id: 42, ref, event: { milestone: { title } } });
  for (const title of ['Visual polish', 'Q1 planning', 'next', '', 'version 2', 'vNext']) {
    const want = /^v\d/i.test(title) ? queue : 'release-noop-42';
    assert.equal(milestone(title), want, JSON.stringify(title));
  }
  // Release milestones (v<digit>, as run.mjs reads them) join the queue; so
  // does V<digit>, which run.mjs treats as planning: the safe direction.
  for (const title of ['v1.2.0', 'v0.1.0', 'v9', 'V2.0.0']) assert.equal(milestone(title), queue, title);
  // run.mjs trims the title, so a leading space stays in the queue.
  for (const title of [' v1.2.0', ' Visual polish']) assert.equal(milestone(title), queue, JSON.stringify(title));
  assert.equal(callerGroup({ event_name: 'push', run_id: 42, ref }), queue);
  assert.equal(callerGroup({ event_name: 'workflow_dispatch', run_id: 42, ref }), queue);
  assert.equal(callerGroup({ event_name: 'push', run_id: 42, ref: 'refs/heads/x' }), 'release-version-refs/heads/x');
});

test('a dry run and a publish in one workflow run upload different artifacts', () => {
  const wf = readFileSync(new URL('../.github/workflows/assets-publish.yml', import.meta.url), 'utf8');
  const name = "assets-publish-${{ github.run_id }}-${{ github.run_attempt }}${{ inputs.dry_run && '-dry-run' || '' }}";
  // Once as the build job's output, once as the name actions/assets-build uploads.
  assert.equal(wf.split(`artifact: ${name}\n`).length, 3, 'build output and upload name');
  assert.equal(wf.split('name: ${{ needs.build.outputs.artifact }}').length, 3, 'npm and pages download the output');
  const build = readFileSync(new URL('../.github/workflows/assets-build.yml', import.meta.url), 'utf8');
  assert.match(build, /artifact: assets-build-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\$\{\{ inputs\.artifact_suffix \}\}\n/);
});

test('assets-build.yml never runs a fork pull request on a self-hosted runner', () => {
  const build = readFileSync(new URL('../.github/workflows/assets-build.yml', import.meta.url), 'utf8');
  const runsOn = build.split('\n').find((l) => l.trim().startsWith('runs-on:'));
  assert.ok(
    runsOn.includes(`runs-on: \${{ fromJSON((github.event.pull_request != null && github.event.pull_request.head.repo.full_name != github.repository) && '["ubuntu-latest"]' || (inputs.runs_on`),
    'the fork check comes first, before the caller runs_on',
  );
  const action = readFileSync(new URL('../actions/assets-build/action.yml', import.meta.url), 'utf8');
  assert.match(action, /name: \$\{\{ inputs\.artifact \}\}\n/);
});

// .github#261: a thrown error is one encoded ::error:: line. runnerCommands
// (workflow-command.mjs) reads the log as the runner does.

test('a thrown error that is not a PublishError prints one encoded ::error:: line', () => {
  const dir = join(tmp(), 'x\r\n::stop-commands::y%');
  const cli = spawnSync(process.execPath, [new URL('./assets-publish.mjs', import.meta.url).pathname, 'verify'], {
    encoding: 'utf8',
    env: { ...process.env, ARTIFACT_DIR: dir, NAME: 'a', VERSION: '1.0.0', TARBALL: 'a-1.0.0.tgz', ARCHIVE: 'site.tgz' },
  });
  assert.equal(cli.status, 1);
  const log = cli.stdout + cli.stderr;
  assert.deepEqual(runnerCommands(log), ['error'], log);
  assert.match(log, /^::error::ENOENT.*x%0D%0A::stop-commands::y%25/m);
});

// .github#270: npmjs is for public repos only, on a GitHub-hosted runner
// (npm Trusted Publishing supports cloud-hosted runners only). Visibility
// comes from the event, never from an input.
function workflowJob(name, file = 'assets-publish.yml') {
  const wf = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
  const start = wf.indexOf(`\n  ${name}:\n`);
  assert.ok(start > 0, `job ${name}`);
  const rest = wf.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

// GitHub expression subset: ==, !, &&, ||, format, literals, contexts.
// && and || return an operand; string == compares case-insensitively.
function evalExpr(expr, ctx) {
  const js = expr
    .replace(/\bgithub(\.[a-z_]+)+|\binputs\.[a-z_]+/g, (ref) => `ctx(${JSON.stringify(ref)})`)
    .replace(/==/g, '===');
  assert.doesNotMatch(js.replace(/'[^']*'|"[^"]*"/g, ''), /[;`{}]|=>|\bnew\b/, 'only an expression');
  const get = (ref) => ref.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
  const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => (a[i] === undefined || a[i] === null ? '' : String(a[i])));
  return new Function('ctx', 'format', `return (${js});`)(get, format);
}

test('npm job: public repos only, on ubuntu-latest whatever runs_on says (#270)', () => {
  const job = workflowJob('npm');
  const runsOn = job.split('\n').filter((l) => /^ {4}runs-on:/.test(l));
  assert.deepEqual(runsOn, ['    runs-on: ubuntu-latest']);
  assert.doesNotMatch(job, /inputs\.runs_on/);
  const ifLine = job.split('\n').find((l) => /^ {4}if:/.test(l));
  const expr = /^ {4}if: \$\{\{ (.*) \}\}$/.exec(ifLine)[1];
  const run = (privateRepo, inputs = {}) =>
    evalExpr(expr, {
      github: { event: { repository: privateRepo === undefined ? {} : { private: privateRepo } } },
      inputs: { dry_run: false, npm_publish: true, runs_on: '', ...inputs },
    });
  assert.equal(run(false), true, 'public repo publishes to npmjs');
  assert.equal(run(true), false, 'private repo never reaches npmjs');
  assert.equal(run(undefined), false, 'unknown visibility never reaches npmjs');
  assert.equal(run(true, { runs_on: '["ubuntu-latest"]' }), false, 'no input opens npmjs to a private repo');
  assert.equal(run(false, { dry_run: true }), false);
  assert.equal(run(false, { npm_publish: false }), false);
  // Trusted Publishing: OIDC only, never a token.
  assert.match(job, /\n {6}id-token: write\n/);
  assert.doesNotMatch(job, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./);
});

// .github#270: GitHub Packages is a separate, opt-in workflow, so v1 callers
// that grant only id-token: write keep starting (GitHub checks every called
// job's permissions when the run starts).
const GHP = 'assets-publish-github-packages.yml';

test('GitHub Packages: packages: write only on the publish job, never id-token (#270)', () => {
  const wf = readFileSync(new URL(`../.github/workflows/${GHP}`, import.meta.url), 'utf8');
  assert.doesNotMatch(wf.replace(/^\s*#.*$/gm, ''), /id-token/);
  assert.match(wf, /\npermissions: \{\}\n/);
  const perms = (job) => /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(job)[1].trim().split(/\n\s*/);
  const build = workflowJob('build', GHP);
  const publish = workflowJob('github-packages', GHP);
  assert.deepEqual(perms(build), ['contents: read']);
  assert.deepEqual(perms(publish), ['contents: read', 'packages: write']);
  assert.match(publish, /\n {4}needs: build\n {4}if: \$\{\{ !inputs\.dry_run \}\}\n/);
  // No caller checkout or install where the write token is.
  assert.doesNotMatch(publish, /pnpm|npm (ci|install)|ref: refs\/tags/);
  assert.match(publish, /run: bash "\$\{GITHUB_WORKSPACE\}\/\.github-workflows-src\/scripts\/assets-github-packages\.sh"\n/);
  assert.match(publish, /REPO_PRIVATE: \$\{\{ format\('\{0\}', github\.event\.repository\.private\) \}\}\n/);
  // Fail closed: default branch, vX.Y.Z, then actions/assets-build's plan
  // (release-version's commit for that tag, on the default branch).
  assert.match(build, /"\$\{GITHUB_REF\}" != "refs\/heads\/\$\{DEFAULT_BRANCH\}"/);
  assert.match(build, /ref: \$\{\{ !inputs\.dry_run && format\('refs\/tags\/\{0\}', inputs\.tag\) \|\| '' \}\}\n/);
  assert.match(build, /uses: \.\/\.github-workflows-src\/actions\/assets-build .*\n\s+with:\n\s+dry_run: \$\{\{ inputs\.dry_run \}\}\n\s+tag: \$\{\{ inputs\.tag \}\}\n/);
  // Its own artifact: the caller's assets-publish run uploads assets-publish-*.
  const name = "assets-github-packages-${{ github.run_id }}-${{ github.run_attempt }}${{ inputs.dry_run && '-dry-run' || '' }}";
  assert.equal(wf.split(`artifact: ${name}\n`).length, 3, 'build output and upload name');
});

test('docs: the GitHub Packages caller job grants what the workflow asks for (#270)', () => {
  const doc = readFileSync(new URL('../docs/assets.md', import.meta.url), 'utf8');
  const block = doc.split('#### GitHub Packages')[1].split('```yaml\n')[1].split('```')[0];
  const lines = block.split('\n').map((l) => l.replace(/ #.*$/, '').trim());
  assert.equal(lines[0], 'github-packages:');
  assert.ok(lines.includes('needs: [release, publish]'), 'after publish, so npmjs has the version');
  assert.ok(lines.includes("if: needs.release.outputs.released == 'true'"));
  assert.ok(lines.includes(`uses: singleton-sd/.github/.github/workflows/${GHP}@v1`));
  assert.ok(lines.includes('tag: ${{ needs.release.outputs.tag }}'));
  const granted = lines.slice(lines.indexOf('permissions:') + 1, lines.indexOf('permissions:') + 3);
  assert.deepEqual(granted, ['contents: read', 'packages: write']);
});

test('a private repo is told why npmjs was skipped (#270)', () => {
  const build = workflowJob('build');
  const step = build.slice(build.indexOf('- name: Note the npmjs skip'));
  const expr = /\n {8}if: \$\{\{ (.*) \}\}\n/.exec(step)[1];
  const run = (privateRepo, inputs = {}) =>
    evalExpr(expr, {
      github: { event: { repository: privateRepo === undefined ? {} : { private: privateRepo } } },
      inputs: { dry_run: false, npm_publish: true, ...inputs },
    });
  assert.equal(run(true), true);
  assert.equal(run(undefined), true, 'unknown visibility is skipped too, so say so');
  assert.equal(run(false), false, 'a public repo publishes to npmjs');
  assert.equal(run(true, { dry_run: true }), false);
  assert.equal(run(true, { npm_publish: false }), false);
  assert.match(step, /::notice::Private repo: npmjs is skipped\..*docs\/assets\.md#github-packages/);
});
