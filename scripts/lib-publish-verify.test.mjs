import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEntries, checkFileName, checkManifest, checkSet } from './lib-publish-verify.mjs';
import { runnerCommands } from './workflow-command.mjs';

const SCRIPT = fileURLToPath(new URL('./lib-publish-verify.mjs', import.meta.url));

test('manifest: only @singleton-sd names', () => {
  assert.deepEqual(checkManifest({ name: '@singleton-sd/a', version: '1.0.0' }, 'a.tgz'), {
    name: '@singleton-sd/a',
    version: '1.0.0',
  });
  assert.throws(() => checkManifest({ name: 'left-pad', version: '1.0.0' }, 'x'), /not an @singleton-sd/);
});

test('manifest: publishConfig may only name GitHub Packages', () => {
  checkManifest({ name: '@singleton-sd/a', publishConfig: { registry: 'https://npm.pkg.github.com/' } }, 'a');
  checkManifest({ name: '@singleton-sd/a', publishConfig: { access: 'restricted' } }, 'a');
  assert.throws(
    () => checkManifest({ name: '@singleton-sd/a', publishConfig: { registry: 'https://evil.example' } }, 'a'),
    /registry must be/,
  );
  checkManifest({ name: '@singleton-sd/a', publishConfig: { tag: 'next', provenance: false, directory: 'dist', access: 'public', executableFiles: ['./dist/cli.js'], linkDirectory: false } }, 'a');
  assert.throws(() => checkManifest({ name: '@singleton-sd/a', publishConfig: { tag: 'a b' } }, 'a'), /dist-tag/);
  assert.throws(() => checkManifest({ name: '@singleton-sd/a', publishConfig: { proxy: 'http://x' } }, 'a'), /not allowed/);
  assert.throws(() => checkManifest({ name: '@singleton-sd/a', publishConfig: { 'https-proxy': 'http://x' } }, 'a'), /not allowed/);
  assert.throws(() => checkManifest({ name: '@singleton-sd/a', publishConfig: { access: 'secret' } }, 'a'), /restricted or public/);
  assert.throws(() => checkManifest({ name: '@singleton-sd/a', publishConfig: [] }, 'a'), /object/);
});

test('entries: everything under package/, one manifest', () => {
  checkEntries(['package/package.json', 'package/dist/index.js'], 'a');
  checkEntries(['./package/', './package/package.json'], 'a');
  assert.throws(() => checkEntries(['package/package.json', 'x/package.json'], 'a'), /outside package/);
  assert.throws(() => checkEntries(['package/package.json', 'package/../x'], 'a'), /outside package/);
  assert.throws(() => checkEntries(['package/package.json', 'package/./package.json'], 'a'), /not a plain path/);
  assert.throws(() => checkEntries(['package/package.json', 'package//package.json'], 'a'), /not a plain path/);
  assert.throws(() => checkEntries(['package/package.json', '/package/package.json'], 'a'), /not a plain path/);
  assert.throws(() => checkEntries(['package/dist/index.js'], 'a'), /found 0/);
  assert.throws(() => checkEntries(['package/package.json', './package/package.json'], 'a'), /found 2/);
});

test('set: exactly the planned names at the planned version', () => {
  const e = (name, version = '1.0.0') => ({ file: `${name}.tgz`, name, version });
  checkSet([e('@singleton-sd/a'), e('@singleton-sd/b')], '@singleton-sd/a,@singleton-sd/b', '1.0.0');
  assert.throws(() => checkSet([e('@singleton-sd/a')], '@singleton-sd/a,@singleton-sd/b', '1.0.0'), /No tarball/);
  assert.throws(
    () => checkSet([e('@singleton-sd/a'), e('@singleton-sd/c')], '@singleton-sd/a', '1.0.0'),
    /did not select/,
  );
  assert.throws(() => checkSet([e('@singleton-sd/a'), e('@singleton-sd/a')], '@singleton-sd/a', '1.0.0'), /more than one/);
  assert.throws(() => checkSet([e('@singleton-sd/a', '2.0.0')], '@singleton-sd/a', '1.0.0'), /expected version/);
  assert.throws(() => checkSet([], '', '1.0.0'), /EXPECTED_NAMES is empty/);
});

test('CLI reads real tarballs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-'));
  const make = (slug, manifest) => {
    const src = path.join(dir, `src-${slug}`, 'package');
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, 'package.json'), JSON.stringify(manifest));
    execFileSync('tar', ['-czf', path.join(dir, 'out', `${slug}.tgz`), '-C', path.dirname(src), 'package']);
  };
  mkdirSync(path.join(dir, 'out'));
  make('a', { name: '@singleton-sd/a', version: '0.1.0' });
  make('b', { name: '@singleton-sd/b', version: '0.1.0', publishConfig: { registry: 'https://npm.pkg.github.com' } });
  const out = execFileSync(process.execPath, [SCRIPT, path.join(dir, 'out')], {
    env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a,@singleton-sd/b', VERSION: '0.1.0' },
    encoding: 'utf8',
  });
  assert.match(out, /a\.tgz\t@singleton-sd\/a@0\.1\.0\tsha512-\S+\n.*b\.tgz\t@singleton-sd\/b@0\.1\.0\tsha512-\S+\n$/s);
  // The third column is npm's dist.integrity of the tarball bytes (#41).
  const first = out.split('\n')[0].split('\t');
  assert.equal(first[2], `sha512-${createHash('sha512').update(readFileSync(first[0])).digest('base64')}`);
  assert.match(first[2], /^sha512-[A-Za-z0-9+/]{86}==$/);
  // A second top folder with another manifest is refused.
  const evil = path.join(dir, 'evil');
  mkdirSync(path.join(evil, 'package'), { recursive: true });
  mkdirSync(path.join(evil, 'x'), { recursive: true });
  writeFileSync(path.join(evil, 'package', 'package.json'), JSON.stringify({ name: '@singleton-sd/d', version: '0.1.0' }));
  writeFileSync(path.join(evil, 'x', 'package.json'), JSON.stringify({ name: '@singleton-sd/zzz', version: '9.9.9' }));
  mkdirSync(path.join(dir, 'out2'));
  execFileSync('tar', ['-czf', path.join(dir, 'out2', 'd.tgz'), '-C', evil, 'package', 'x']);
  assert.throws(
    () =>
      execFileSync(process.execPath, [SCRIPT, path.join(dir, 'out2')], {
        env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/d', VERSION: '0.1.0' },
        stdio: 'pipe',
      }),
    (error) => /outside package/.test(String(error.stderr)),
  );
  make('c', { name: '@singleton-sd/c', version: '0.1.0', publishConfig: { registry: 'https://evil.example' } });
  assert.throws(() =>
    execFileSync(process.execPath, [SCRIPT, path.join(dir, 'out')], {
      env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a,@singleton-sd/b,@singleton-sd/c', VERSION: '0.1.0' },
      stdio: 'pipe',
    }),
  );
});

// .github#311: a thrown message holds caller data (a manifest's version, a
// tarball's name). It comes out as one encoded ::error:: line.
test('CLI errors are one encoded ::error:: line, and odd tarball names are refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-err-'));
  const pack = (out, file, manifest) => {
    const src = path.join(dir, `src-${out}`, 'package');
    mkdirSync(src, { recursive: true });
    mkdirSync(path.join(dir, out), { recursive: true });
    writeFileSync(path.join(src, 'package.json'), JSON.stringify(manifest));
    execFileSync('tar', ['-czf', path.join(dir, out, file), '-C', path.dirname(src), 'package']);
  };
  const run = (out) =>
    spawnSync(process.execPath, [SCRIPT, path.join(dir, out)], {
      env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
      encoding: 'utf8',
    });
  const payload = 'x\r\n::stop-commands::y%';
  pack('v', 'a.tgz', { name: '@singleton-sd/a', version: `1.0.0${payload}` });
  let r = run('v');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stderr), ['error']);
  assert.match(r.stderr, /%0D%0A::stop-commands::y%25/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no raw stack');
  for (const name of ['a\tb.tgz', `a${payload.replace('%', '')}.tgz`, '-a.tgz']) {
    const out = `n${name.length}${name.charCodeAt(1)}`;
    pack(out, name, { name: '@singleton-sd/a', version: '0.1.0' });
    r = run(out);
    assert.equal(r.status, 1, JSON.stringify(name));
    assert.equal(r.stdout, '', JSON.stringify(name));
    assert.match(r.stderr, /not a plain file name/);
    assert.deepEqual(runnerCommands(r.stderr), ['error']);
  }
  assert.equal(checkFileName('singleton-sd-kit-ui-1.2.3.tgz'), 'singleton-sd-kit-ui-1.2.3.tgz');
});

test("tar's warnings about caller archive text never reach the log raw", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-pax-'));
  mkdirSync(path.join(dir, 'out'));
  // A pax header keyword holding a newline and a command (GNU tar warns
  // about unknown keywords and quotes them unescaped).
  const py = [
    'import io, sys, tarfile',
    'data = b\'{"name":"@singleton-sd/a","version":"0.1.0"}\'',
    'info = tarfile.TarInfo("package/package.json"); info.size = len(data)',
    'info.pax_headers = {"weird\\n::warning::pwned": "x"}',
    'with tarfile.open(sys.argv[1], "w:gz", format=tarfile.PAX_FORMAT) as t: t.addfile(info, io.BytesIO(data))',
  ].join('\n');
  execFileSync('python3', ['-I', '-c', py, path.join(dir, 'out', 'a.tgz')]);
  const r = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'out')], {
    env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
    encoding: 'utf8',
  });
  assert.deepEqual(runnerCommands(r.stderr), []);
  assert.doesNotMatch(r.stderr, /pwned/);
});
