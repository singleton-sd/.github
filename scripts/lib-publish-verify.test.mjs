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
  const dots = /has a segment that is empty or '\.' or '\.\.' on Windows or macOS/;
  refused('package/x/.. /package.json', dots);
  refused('package/ /package.json', dots);
  refused('package/.../a.js', dots);
  refused('package/\u200c/a.js', dots);
  refused('package/PACKAG~1.JSO', /8\.3 short-name segment/);
  refused('package/lib~2/x.js', /8\.3 short-name segment/);
  refused('package/ABCDEF~1', /8\.3 short-name segment/);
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
    badMtime: [{ entries: [manifest, { name: 'package/t.js', pax: { mtime: 'abc' } }] }, /pax mtime "abc" is not a number/],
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
