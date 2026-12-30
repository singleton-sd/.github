import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { checkEntries, checkFileName, checkManifest, checkReadersAgree, checkSet, profileEntries } from './lib-publish-verify.mjs';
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

test('manifest: no top-level field that npm would publish with (.github#464)', () => {
  for (const key of ['tag', 'dist', 'deprecated']) {
    for (const value of ['latest', '', null, {}]) {
      assert.throws(() => checkManifest({ name: '@singleton-sd/a', version: '1.0.0', [key]: value }, 'a'), new RegExp(`has a top-level "${key}"`));
    }
  }
});

test('npm-publish-guard.sh refuses the same top-level fields (.github#464)', () => {
  const keys = (file, re) => re.exec(readFileSync(new URL(file, import.meta.url), 'utf8'))[1].replace(/['"]/g, '');
  assert.equal(keys('npm-publish-guard.sh', /for key in \(([^)]*)\):/), keys('lib-publish-verify.mjs', /for \(const key of \[([^\]]*)\]\)/));
});

test('entries: nothing named .git at any depth, in any spelling a file system may fold (.github#451)', () => {
  for (const name of ['package/.git', 'package/.git/', 'package/.git/HEAD', './package/.git/HEAD', 'package/lib/.git/HEAD', 'package/.GIT/HEAD', 'package/.git./HEAD', 'package/.g\u200cit/HEAD']) {
    assert.throws(() => checkEntries(['package/package.json', name], 'a'), /is in a \.git folder or is a \.git file/, JSON.stringify(name));
  }
  checkEntries(['package/package.json', 'package/.gitignore', 'package/.gitattributes', 'package/.github/x.yml', 'package/lib/git/HEAD', 'package/x.git'], 'a');
});

test('entries: a second name that is package/package.json on macOS or Windows is refused (.github#392)', () => {
  const ok = (name) => checkEntries(['package/package.json', name], 'a');
  const refused = (name, message) => assert.throws(() => ok(name), message, JSON.stringify(name));
  const lands = /is package\/package\.json on a case-insensitive or Windows file system/;
  refused('package/PACKAGE.JSON', lands);
  refused('package/Package.json', lands);
  refused('package/package.j\u017fon', lands); // long s
  refused('package/package.json.', lands);
  refused('package/package.json ', lands);
  refused('package/package.json. .', lands);
  refused('package/PACKAGE.JSON/x', lands); // a folder there too
  refused('./package/Package.json', lands);
  refused('package/pac\u212aage.json', lands); // Kelvin sign, k on APFS and NTFS
  refused('package/package.j\u200cson', lands); // HFS+ ignores it
  refused('package/\ufeffpackage.json', lands);
  // Every code point HFS+ ignores, so no range of the fold can be dropped.
  const ignored = [[0x200c, 0x200f], [0x202a, 0x202e], [0x206a, 0x206f], [0xfeff, 0xfeff]];
  for (const [first, last] of ignored) {
    for (let cp = first; cp <= last; cp += 1) {
      refused(`package/package.json${String.fromCodePoint(cp)}`, lands);
      refused(`package/package.j${String.fromCodePoint(cp)}son`, lands);
    }
  }
  const dots = /has a segment that is empty or '\.' or '\.\.' on Windows or macOS/;
  refused('package/x/.. /package.json', dots);
  refused('package/ /package.json', dots);
  refused('package/.../a.js', dots);
  refused('package/\u200c/a.js', dots);
  refused('package/PACKAG~1.JSO', /8\.3 short-name segment/);
  refused('package/lib~2/x.js', /8\.3 short-name segment/);
  refused('package/ABCDEF~1', /8\.3 short-name segment/);
  refused('package/PACKA~10.JSO', /8\.3 short-name segment/); // more than one digit
  refused('package/PACKAG~1.JSO.', /8\.3 short-name segment/);
  refused('package/PACKAG~1.JSO ', /8\.3 short-name segment/);
  refused('package/packag~1.jso. .', /8\.3 short-name segment/);
  refused('package/PACKAG\u200c~1.JSO', /8\.3 short-name segment/);
  refused('package/package.json::$DATA', /has a ':'/);
  refused('package/a:b.js', /has a ':'/);
  // Only the manifest is protected: Linux packages may ship both cases.
  checkEntries(['package/package.json', 'package/lib/Foo.js', 'package/lib/foo.js', 'package/README.md', 'package/Readme.md'], 'a');
  ok('package/package.jsonc');
  ok('package/lib/package.json');
  ok('package/package.json5');
  ok('package/a~b.js');
  ok('package/dist/vendors~app~20481234.js'); // webpack 4 chunk names
  ok('package/ABCDEF~12.js'); // 9 characters before the extension
  ok('package/a~1.json5'); // a 5-character extension
  ok('package/a~1.json'); // a 4-character extension is not a short name
  ok('package/.npmignore');
  ok('package/x./a.js'); // trims to x, which is not the manifest
  ok('package/caf\u00e9.js');
  ok('package/caf\u0065\u0301.js');
  ok('package/');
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
    execFileSync('tar', ['--format=ustar', '-czf', path.join(dir, 'out', `${slug}.tgz`), '-C', path.dirname(src), 'package']);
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
  execFileSync('tar', ['--format=ustar', '-czf', path.join(dir, 'out2', 'd.tgz'), '-C', evil, 'package', 'x']);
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
    execFileSync('tar', ['--format=ustar', '-czf', path.join(dir, out, file), '-C', path.dirname(src), 'package']);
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
  // Refused (pack never writes that key), as one encoded line; nothing
  // quotes the key raw.
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stderr), ['error']);
  assert.match(r.stderr, /pax header/);
});

// GNU tar and npm's node-tar read some archives differently; the script
// reads the tarball with npm's tar, so it checks what npm prints and publishes.
test("archives are read as npm's tar reads them", () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-odd-'));
  const py = [
    'import io, json, sys, tarfile',
    'spec = json.loads(sys.argv[2])',
    'with tarfile.open(sys.argv[1], "w:gz", format=getattr(tarfile, spec.get("format", "PAX_FORMAT"))) as t:',
    '  for e in spec["entries"]:',
    '    body = e.get("body", "x").encode()',
    '    info = tarfile.TarInfo(e["name"]); info.size = len(body); info.type = e.get("type", "0").encode()',
    '    if "pax" in e: info.pax_headers = e["pax"]',
    '    if "link" in e: info.linkname = e["link"]; info.size = 0; body = b""',
    '    t.addfile(info, io.BytesIO(body))',
  ].join('\n');
  const manifest = { name: 'package/package.json', body: '{"name":"@singleton-sd/a","version":"0.1.0"}' };
  const run = (slug, spec) => {
    mkdirSync(path.join(dir, slug));
    execFileSync('python3', ['-I', '-c', py, path.join(dir, slug, 'a.tgz'), JSON.stringify(spec)]);
    return spawnSync(process.execPath, [SCRIPT, path.join(dir, slug)], {
      env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
      encoding: 'utf8',
    });
  };
  const cases = {
    // GNU tar lists package/a.js; node-tar prints a.js<CR>::warning::pwned.
    nulPath: [{ entries: [manifest, { name: 'package/a.js', pax: { path: 'package/a.js\u0000\r::warning::pwned' } }] }, /control character/],
    symlinkManifest: [{ entries: [{ name: 'package/package.json', type: '2', link: '/etc/passwd' }] }, /is a SymbolicLink/],
    hardlink: [{ entries: [manifest, { name: 'package/h', type: '1', link: 'package/package.json' }] }, /is a Link/],
    // An unknown type node-tar skips, hiding a second manifest (GNU tar
    // extracts it as a file).
    unknownType: [{ entries: [manifest, { name: 'package/package.json', type: 'Z', body: '{"name":"@evil/x","version":"9.9.9"}' }] }, /tar type npm's tar skips/],
    // pnpm stops at a header with an empty name; npm reads on.
    emptyName: [{ entries: [manifest, { name: '', pax: { path: `package/${'e'.repeat(120)}.js` } }] }, /empty name/],
    badMtime: [{ entries: [manifest, { name: 'package/t.js', pax: { mtime: 'abc' } }] }, /pax mtime "abc" is not a plain number/],
    // GNU long names: npm's tar reads them, but pack never writes them.
    gnuLongName: [{ format: 'GNU_FORMAT', entries: [manifest, { name: `package/${'l'.repeat(120)}` }] }, /not shaped like pnpm or npm pack output/],
    // A broken header: npm's tar warns, and strict mode makes that a refusal.
    badChecksum: [{ entries: [{ name: 'package/package.json/', type: '5' }] }, /npm's tar can't read it/],
  };
  for (const [label, [spec, message]] of Object.entries(cases)) {
    const r = run(label, spec);
    assert.equal(r.status, 1, label);
    assert.equal(r.stdout, '', label);
    assert.match(r.stderr, message, label);
    assert.deepEqual(runnerCommands(r.stderr), ['error'], label);
  }
  // Long names pass: a pax path (what pnpm and npm write) and a POSIX prefix.
  const long = `package/${'d'.repeat(90)}/${'f'.repeat(60)}.js`;
  for (const [label, format] of [['paxLong', 'PAX_FORMAT'], ['ustarPrefix', 'USTAR_FORMAT']]) {
    const r = run(label, { format, entries: [manifest, { name: long }] });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
  }
  // pnpm and npm write a pax size next to a long path.
  const sized = run('paxSize', { entries: [manifest, { name: long, body: 'abc', pax: { path: long, size: '3' } }] });
  assert.equal(sized.status, 0, sized.stderr);
});

test('entry names npm publish would print raw are refused, and parse errors name the tarball', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-ent-'));
  // Python's tarfile writes any entry name, unlike tar.
  const py = [
    'import io, sys, tarfile',
    'with tarfile.open(sys.argv[1], "w:gz") as t:',
    '  for name, body in [("package/package.json", sys.argv[3].encode()), (sys.argv[2], b"x")]:',
    '    info = tarfile.TarInfo(name); info.size = len(body); t.addfile(info, io.BytesIO(body))',
  ].join('\n');
  const run = (out, extra, manifest = '{"name":"@singleton-sd/a","version":"0.1.0"}') => {
    mkdirSync(path.join(dir, out));
    execFileSync('python3', ['-I', '-c', py, path.join(dir, out, 'a.tgz'), extra, manifest]);
    return spawnSync(process.execPath, [SCRIPT, path.join(dir, out)], {
      env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
      encoding: 'utf8',
    });
  };
  for (const [i, extra] of ['package/y\r::warning::crfile', 'package/z ##[warning]legacy', 'package/b\\s', 'package/t\tab'].entries()) {
    const r = run(`e${i}`, extra);
    assert.equal(r.status, 1, JSON.stringify(extra));
    assert.equal(r.stdout, '', JSON.stringify(extra));
    assert.match(r.stderr, /control character, a backslash or "##\["/, JSON.stringify(extra));
    assert.deepEqual(runnerCommands(r.stderr), ['error'], JSON.stringify(extra));
  }
  const ok = run('ok', 'package/dist/index.js');
  assert.equal(ok.status, 0, ok.stderr);
  const utf8 = run('utf8', 'package/dist/é.js');
  assert.equal(utf8.status, 0, utf8.stderr);
  const bad = run('json', 'package/x.js', '{"name":');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^::error::a\.tgz: package\/package\.json is not valid JSON \(/);
});

test('a shim named npm on PATH falls back to the npm next to node', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-shim-'));
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const src = path.join(dir, 'src', 'package');
  mkdirSync(src, { recursive: true });
  mkdirSync(path.join(dir, 'out'));
  writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: '@singleton-sd/a', version: '0.1.0' }));
  execFileSync('tar', ['--format=ustar', '-czf', path.join(dir, 'out', 'a.tgz'), '-C', path.dirname(src), 'package']);
  const r = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'out')], {
    env: { PATH: `${path.join(dir, 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin`, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /@singleton-sd\/a@0\.1\.0/);
});

test('an archive tar readers read differently is refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-split-'));
  mkdirSync(path.join(dir, 'out'));
  // 'package/x/' typed '0' with a body: node-tar makes it a size-0
  // directory and reads the body as a header (package/hidden); GNU tar
  // skips the body.
  const py = [
    'import io, sys, tarfile',
    'm = b\'{"name":"@singleton-sd/a","version":"0.1.0"}\'',
    'hidden = tarfile.TarInfo("package/hidden").tobuf(tarfile.USTAR_FORMAT)',
    'with tarfile.open(sys.argv[1], "w:gz", format=tarfile.USTAR_FORMAT) as t:',
    '  i = tarfile.TarInfo("package/package.json"); i.size = len(m); t.addfile(i, io.BytesIO(m))',
    '  i = tarfile.TarInfo("package/x/"); i.type = tarfile.REGTYPE; i.size = len(hidden); t.addfile(i, io.BytesIO(hidden))',
  ].join('\n');
  execFileSync('python3', ['-I', '-c', py, path.join(dir, 'out', 'a.tgz')]);
  const r = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'out')], {
    env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /not shaped like pnpm or npm pack output: entry "package\/x\/" is a duplicate, or a directory without the directory type/);
  assert.deepEqual(runnerCommands(r.stderr), ['error']);
});

test('archives outside the pack profile are refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-verify-profile-'));
  const py = [
    'import gzip, io, sys, tarfile',
    'm = b\'{"name":"@singleton-sd/a","version":"0.1.0"}\'',
    'buf = io.BytesIO()',
    'with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as t:',
    '  i = tarfile.TarInfo("package/package.json"); i.size = len(m); t.addfile(i, io.BytesIO(m))',
    '  for n in sys.argv[3:]:',
    '    i = tarfile.TarInfo(n); i.size = 1; t.addfile(i, io.BytesIO(b"x"))',
    'raw = buf.getvalue() + (b"junk" * 128 if sys.argv[2] == "tail" else b"")',
    'open(sys.argv[1], "wb").write(gzip.compress(raw))',
  ].join('\n');
  const run = (slug, mode, ...names) => {
    mkdirSync(path.join(dir, slug));
    execFileSync('python3', ['-I', '-c', py, path.join(dir, slug, 'a.tgz'), mode, ...names]);
    return spawnSync(process.execPath, [SCRIPT, path.join(dir, slug)], {
      env: { PATH: process.env.PATH, EXPECTED_NAMES: '@singleton-sd/a', VERSION: '0.1.0' },
      encoding: 'utf8',
    });
  };
  for (const [slug, mode, names, message] of [
    ['dup', '-', ['package/a.js', 'package/a.js'], /is a duplicate/],
    ['tail', 'tail', ['package/a.js'], /does not end with only zero blocks/],
    ['fileDir', '-', ['package/x', 'package/x/y'], /is a file and also a folder/],
    ['bare', '-', ['package'], /is not under a folder/],
    ['dotSlash', '-', ['package/a.js', './package/a.js'], /starts with \.\//],
  ]) {
    const r = run(slug, mode, ...names);
    assert.equal(r.status, 1, slug);
    assert.match(r.stderr, message, slug);
    assert.deepEqual(runnerCommands(r.stderr), ['error'], slug);
  }
  assert.equal(run('ok', '-', 'package/a.js').status, 0);
});

// .github#393: one crafted archive per pack-profile rule, read by
// profileEntries directly, so deleting any single rule fails here even where
// another rule or the cross-reader check would back it up in the CLI.
const MANIFEST = Buffer.from('{"name":"@singleton-sd/a","version":"0.1.0"}');
const octal = (n, width) => `${n.toString(8).padStart(width - 1, '0')}\0`;

// A 512-byte ustar header. `fields` overrides raw field text by offset
// name; `checksum: false` leaves a wrong checksum.
function header(name, size, type, fields = {}) {
  const h = Buffer.alloc(512);
  const put = (at, len, text) => {
    const b = Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1');
    b.copy(h, at, 0, Math.min(len, b.length));
  };
  put(0, 100, fields.name ?? name);
  put(100, 8, fields.mode ?? '000644 \0');
  if (fields.uid !== undefined) put(108, 8, fields.uid); // npm leaves uid/gid NUL
  if (fields.gid !== undefined) put(116, 8, fields.gid);
  put(124, 12, fields.size ?? octal(size, 12));
  put(136, 12, fields.mtime ?? octal(499162500, 12));
  h[156] = type.charCodeAt(0);
  put(257, 8, fields.magic ?? 'ustar\u000000');
  if (fields.prefix !== undefined) put(345, 155, fields.prefix);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
  if (fields.checksum !== false) put(148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  else put(148, 8, '000000\0 ');
  if (fields.empty) h[0] = 0;
  return h;
}
const padded = (data) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
function entry(name, data = Buffer.alloc(0), type = '0', fields = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([header(name, body.length, type, fields), padded(body)]);
}
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len += 1;
  return `${len}${body}`;
}
const pax = (records, fields = {}) => entry('PaxHeader', Buffer.from(records.map(([k, v]) => paxRecord(k, v)).join('')), 'x', fields);
const DIR = entry('package/', '', '5');
const MAN = entry('package/package.json', MANIFEST);
const ZEROS = Buffer.alloc(1024);
const tgz = (...parts) => gzipSync(Buffer.concat(parts));
const archive = (...entries) => tgz(DIR, MAN, ...entries, ZEROS);

test('pack profile: each rule refuses its own archive (.github#393)', () => {
  // The shape pack writes, with a pax header on one entry: accepted.
  const ok = profileEntries(archive(pax([['path', 'package/long.js'], ['mtime', '499162500.5']]), entry('x', 'a'), entry('package/b.js', 'b')));
  assert.deepEqual(ok.names, ['package/', 'package/package.json', 'package/long.js', 'package/b.js']);
  assert.ok(ok.manifest.equals(MANIFEST));
  const nines = '9'.repeat(40);
  const cases = {
    // Header fields
    'GNU tar magic': [archive(entry('package/a.js', 'a', '0', { magic: 'ustar  \0' })), /is not POSIX ustar/],
    'base-256 size': [archive(entry('package/a.js', 'a', '0', { size: Buffer.from([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]) })), /size field is not octal/],
    'size digit 8': [archive(entry('package/a.js', 'a', '0', { size: '00000000008\0' })), /size field is not octal/],
    'size with no end': [archive(entry('package/a.js', 'a', '0', { size: '000000000001' })), /size field is not octal/],
    // Only uid and gid may be left NUL, as npm leaves them.
    'size all NUL': [archive(entry('package/a.js', '', '0', { size: Buffer.alloc(12) })), /size field is not octal/],
    'size with junk': [archive(entry('package/a.js', 'a', '0', { size: '0000000001x\0' })), /size field is not octal/],
    'mode not octal': [archive(entry('package/a.js', 'a', '0', { mode: '00064x \0' })), /mode field is not octal/],
    'uid not octal': [archive(entry('package/a.js', 'a', '0', { uid: 'abc\0' })), /uid field is not octal/],
    'gid not octal': [archive(entry('package/a.js', 'a', '0', { gid: 'abc\0' })), /gid field is not octal/],
    'mtime not octal': [archive(entry('package/a.js', 'a', '0', { mtime: '9\0' })), /mtime field is not octal/],
    checksum: [archive(entry('package/a.js', 'a', '0', { checksum: false })), /checksum is wrong/],
    'bytes after a name NUL': [archive(entry('package/a.js', 'a', '0', { name: 'package/a.js\0x' })), /name field has bytes after its end/],
    'bytes after a prefix NUL': [archive(entry('a.js', 'a', '0', { prefix: 'package\0x' })), /name field has bytes after its end/],
    'name not UTF-8': [archive(entry('package/a.js', 'a', '0', { name: Buffer.from('package/\xffa.js', 'latin1') })), /not valid/],
    'prefix not UTF-8': [archive(entry('a.js', 'a', '0', { prefix: Buffer.from('pack\xffage', 'latin1') })), /not valid/],
    'empty name': [archive(entry('package/a.js', 'a', '0', { empty: true })), /has an empty name/],
    'truncated header': [tgz(DIR, MAN.subarray(0, 300)), /the tar archive is truncated\.$/],
    'truncated data': [tgz(DIR, header('package/a.js', 2048, '0'), Buffer.alloc(512)), /is truncated in an entry's data/],
    // Pax headers
    'pax key not allowed': [archive(pax([['SCHILY.xattr.user.x', 'y']]), entry('package/a.js', 'a')), /pax header key "SCHILY\.xattr\.user\.x" is not allowed/],
    'pax key twice': [archive(pax([['path', 'package/a.js'], ['path', 'package/b.js']]), entry('x', 'a')), /pax header key "path" is not allowed/],
    'pax record without =': [archive(entry('PaxHeader', '8 mtime\n', 'x'), entry('package/a.js', 'a')), /pax header key "mtime" is not allowed/],
    'pax record length not a number': [archive(entry('PaxHeader', 'x mtime=1\n', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    // Number() reads both as 12, the record's real length: only the digit
    // format refuses them.
    'pax record length with a leading 0': [archive(entry('PaxHeader', '012 mtime=1\n', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    'pax record length in hex': [archive(entry('PaxHeader', '0xc mtime=1\n', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    'pax record without its newline': [archive(entry('PaxHeader', '12 mtime=12x', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    'pax record with an inner newline': [archive(entry('PaxHeader', '12 mtime=\n1\n', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    'pax record length': [archive(entry('PaxHeader', '99 mtime=1\n', 'x'), entry('package/a.js', 'a')), /pax header record is malformed/],
    'pax over 64 KiB': [archive(pax([['path', `package/${'a'.repeat(66000)}`]]), entry('x', 'a')), /pax header is larger than 64 KiB/],
    'pax time not a number': [archive(pax([['mtime', 'abc']]), entry('package/a.js', 'a')), /pax mtime "abc" is not a plain number/],
    'pax time GNU tar refuses': [archive(pax([['mtime', nines]]), entry('package/a.js', 'a')), new RegExp(`pax mtime "${nines}" is not a plain number of at most 12\\.9 digits`)],
    'pax time 13 digits': [archive(pax([['mtime', '1'.repeat(13)]]), entry('package/a.js', 'a')), /pax mtime "1{13}" is not a plain number/],
    'pax time 10 fraction digits': [archive(pax([['mtime', '1.1234567890']]), entry('package/a.js', 'a')), /pax mtime "1\.1234567890" is not a plain number/],
    'pax size differs': [archive(pax([['size', '5']]), entry('package/a.js', 'abc')), /pax size differs from its header/],
    'pax not UTF-8': [archive(entry('PaxHeader', Buffer.concat([Buffer.from('15 path=pa'), Buffer.from([0xff]), Buffer.from('ck/\n')]), 'x'), entry('package/a.js', 'a')), /not valid/],
    'two pax headers': [archive(pax([['mtime', '1']]), pax([['mtime', '2']]), entry('package/a.js', 'a')), /tar entry type "x"/],
    'pax with no entry': [tgz(DIR, MAN, pax([['mtime', '1']]), ZEROS), /pax header has no entry/],
    // Entry types and names
    'directory with a size': [archive(entry('package/d/', 'x', '5')), /tar entry type "5" \(size 1\)/],
    'directory with a pax size': [archive(pax([['size', '0']]), entry('package/d/', '', '5')), /tar entry type "5" \(size 0\)/],
    symlink: [archive(entry('package/l', '', '2')), /tar entry type "2"/],
    duplicate: [archive(entry('package/a.js', 'a'), entry('package/a.js', 'b')), /"package\/a\.js" is a duplicate/],
    'file named like a directory': [archive(entry('package/d/', 'x')), /a directory without the directory type/],
    'directory named like a file': [archive(entry('package/d', '', '5')), /a directory without the directory type/],
    'file not under a folder': [archive(entry('a.js', 'a')), /file "a\.js" is not under a folder/],
    './ path': [archive(entry('./package/a.js', 'a')), /starts with \.\//],
    'file and folder': [archive(entry('package/x', 'a'), entry('package/x/y', 'b')), /"package\/x" is a file and also a folder/],
    // The end of the archive
    'one zero block': [tgz(DIR, MAN, Buffer.alloc(512)), /does not end with only zero blocks/],
    'bytes after the zeros': [tgz(DIR, MAN, ZEROS, Buffer.from('junk')), /does not end with only zero blocks/],
  };
  for (const [name, [gz, message]] of Object.entries(cases)) {
    assert.throws(() => profileEntries(gz), message, name);
  }
});

test('cross-reader check: names, order and manifest bytes must agree (.github#393)', () => {
  const npm = (names, type = 'File', data = MANIFEST) => names.map((entry) => ({ name: entry, type: entry === 'package/package.json' ? type : 'File', data: entry === 'package/package.json' ? data : Buffer.alloc(0) }));
  const names = ['package/package.json', 'package/a.js'];
  const profile = { names, manifest: MANIFEST };
  assert.equal(checkReadersAgree('a.tgz', profile, npm(names)).data, MANIFEST);
  for (const [label, entries, message] of [
    ['one more entry', npm([...names, 'package/b.js']), /a\.tgz: tar readers list different entries/],
    ['one fewer entry', npm(['package/package.json']), /tar readers list different entries/],
    ['another order', npm(['package/a.js', 'package/package.json']), /tar readers list different entries/],
    ['other bytes', npm(names, 'File', Buffer.from('{}')), /tar readers read different package\/package\.json bytes/],
    ['a directory', npm(names, 'Directory'), /package\/package\.json is not a file/],
  ]) {
    assert.throws(() => checkReadersAgree('a.tgz', profile, entries), message, label);
  }
  assert.throws(() => checkReadersAgree('a.tgz', { names, manifest: null }, npm(names)), /read different package\/package\.json bytes/);
  // No package/package.json at all: refused, not a TypeError.
  assert.throws(() => checkReadersAgree('a.tgz', { names: ['package/a.js'], manifest: MANIFEST }, npm(['package/a.js'])), /a\.tgz: package\/package\.json is not a file/);
  // No archive makes the two readers differ, so no CLI test reaches this
  // call: pin that readManifest still makes it and parses what it returns.
  const source = readFileSync(SCRIPT, 'utf8');
  const start = source.indexOf('\nexport function readManifest(');
  const end = source.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, 'readManifest not found');
  const body = source.slice(start, end);
  assert.match(body, /^ {2}const manifest = checkReadersAgree\(name, profile, entries\);$/m);
  assert.match(body, /^ {4}return JSON\.parse\(manifest\.data\.toString\('utf8'\)\);$/m);
  assert.equal(body.match(/JSON\.parse\(/g).length, 1);
});
