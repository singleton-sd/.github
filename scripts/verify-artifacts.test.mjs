// verify-artifacts.mjs refuses an artifact whose shape could make a later
// step of a token job read or write somewhere else (.github#449).
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import { main, readTar, unpack } from './verify-artifacts.mjs';
import { errorText, escapeData, runnerCommands } from './workflow-command.mjs';

const SCRIPT = fileURLToPath(new URL('./verify-artifacts.mjs', import.meta.url));

const made = [];
test.after(() => made.forEach((temp) => rmSync(temp, { recursive: true, force: true })));

/** A RUNNER_TEMP with an artifact folder holding index.html. */
function setup() {
  const temp = mkdtempSync(path.join(tmpdir(), 'verify-artifacts-'));
  made.push(temp);
  const dir = path.join(temp, 'in');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'index.html'), 'hi');
  return { temp, dir, output: path.join(temp, 'output') };
}
const envOf = ({ temp, dir, output }, env) => ({ RUNNER_TEMP: temp, ARTIFACT_DIR: dir, GITHUB_OUTPUT: output, ...env });
/** main() in this process: the command line prints a thrown error the same way (see the command-line test). */
function run(s, env = {}) {
  let out = '';
  try {
    main(envOf(s, env), (line) => { out += `${line}\n`; });
    return { status: 0, out, err: '' };
  } catch (error) {
    return { status: 1, out, err: `::error::${escapeData(errorText(error))}\n` };
  }
}
function runCli(s, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { PATH: process.env.PATH, ...envOf(s, env) } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
function refused(r, pattern) {
  assert.equal(r.status, 1, `exit ${r.status}\n${r.out}${r.err}`);
  assert.match(r.err, /^::error::[^\r\n]*\n$/, 'one ::error:: line');
  assert.deepEqual(runnerCommands(r.out + r.err), ['error']);
  assert.match(r.err, pattern);
}

/** One tar entry with a valid checksum. */
function entry(name, { type = '0', data = '', mode = 0o644, link = '', prefix = '', magic = 'ustar\x0000', size, patch } = {}) {
  const body = Buffer.from(data);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'latin1');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  h.write('0000000\x000000000\0', 108);
  h.write(`${(size ?? body.length).toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write(type, 156);
  h.write(link, 157);
  h.write(magic, 257, 'latin1');
  h.write(prefix, 345);
  patch?.(h);
  h.fill(' ', 148, 156);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const END = Buffer.alloc(1024);
const tarOf = (...entries) => Buffer.concat([...entries, END]);
/** Unpack tar bytes. Nothing may appear in RUNNER_TEMP when the archive is refused. */
function unpackCase(tar, name = 'site.tar') {
  const s = setup();
  writeFileSync(path.join(s.dir, name), tar);
  const r = run(s, { ARTIFACT_ARCHIVE: name });
  const made = readdirSync(s.temp).filter((f) => f !== 'in' && f !== 'output');
  return { ...s, r, made };
}
function refusedArchive(tar, pattern) {
  const { r, made, output } = unpackCase(tar);
  refused(r, pattern);
  assert.deepEqual(made, [], 'nothing was unpacked');
  assert.equal(existsSync(output), false, 'no output');
}

test('the command line exits 0 or 1 and prints what main() reports', () => {
  const good = setup();
  writeFileSync(path.join(good.dir, 'site.tar'), tarOf(entry('a')));
  const ok = runCli(good, { ARTIFACT_ARCHIVE: 'site.tar' });
  assert.equal(ok.status, 0, ok.err);
  assert.match(ok.out, /^Checked 2 file\(s\) in the artifact\.\nChecked and unpacked 1 file\(s\) from site\.tar\.\n$/);
  assert.match(readFileSync(good.output, 'utf8'), /^dir=.*verified-/);
  for (const make of [(d) => symlinkSync('/etc', path.join(d, 'l')), (d) => writeFileSync(path.join(d, 'x\n::add-path::b%0A'), '')]) {
    const s = setup();
    make(s.dir);
    const cli = runCli(s);
    refused(cli, /^::error::/);
    assert.deepEqual(cli, run(s));
  }
});

test('plain files and folders pass, and the files are counted', () => {
  const s = setup();
  mkdirSync(path.join(s.dir, 'assets/.well-known'), { recursive: true });
  writeFileSync(path.join(s.dir, 'assets/.well-known/ünï code.json'), '{}');
  writeFileSync(path.join(s.dir, '.gitkeep'), '');
  const r = run(s);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, 'Checked 3 file(s) in the artifact.\n');
  assert.equal(existsSync(s.output), false);
});

for (const [label, make, pattern] of [
  ['a symlink to a file', (d) => symlinkSync('index.html', path.join(d, 'l')), /"l" is a symbolic link/],
  ['a symlink to a folder', (d) => symlinkSync('/etc', path.join(d, 'l')), /"l" is a symbolic link/],
  ['a dangling symlink', (d) => symlinkSync('nowhere', path.join(d, 'l')), /"l" is a symbolic link/],
  ['a hard link', (d) => linkSync(path.join(d, 'index.html'), path.join(d, 'h')), /is a hard link \(2 links\)/],
  ['a FIFO', (d) => execFileSync('mkfifo', [path.join(d, 'p')]), /"p" is not a plain file or folder/],
  ['a setuid file', (d) => chmodSync(path.join(d, 'index.html'), 0o4755), /setuid or setgid/],
  ['a setgid file', (d) => chmodSync(path.join(d, 'index.html'), 0o2755), /setuid or setgid/],
  ['a setgid folder', (d) => { mkdirSync(path.join(d, 's')); chmodSync(path.join(d, 's'), 0o2755); }, /setuid or setgid/],
  ['.git deep down', (d) => mkdirSync(path.join(d, 'a/b/.git'), { recursive: true }), /"a\/b\/\.git" has a part git reads/],
  ['.GIT', (d) => writeFileSync(path.join(d, '.GIT'), ''), /has a part git reads/],
  ...['\u200c', '\u200f', '\u202a', '\u202e', '\u206a', '\u206f', '\ufeff'].map((c) => [`.git with U+${c.charCodeAt(0).toString(16)}`, (d) => writeFileSync(path.join(d, `.g${c}it`), ''), /has a part git reads/]),
  ['.git with a trailing dot', (d) => writeFileSync(path.join(d, '.git.'), ''), /has a part git reads/],
  ['git~1', (d) => writeFileSync(path.join(d, 'git~1'), ''), /has a part git reads/],
  ['.git as a stream name', (d) => writeFileSync(path.join(d, '.git::$INDEX_ALLOCATION'), ''), /has a part git reads/],
  ...['.git ::$INDEX_ALLOCATION', '.git.:x', '.git . ::$DATA', '.gitmodules ::$DATA', '.gitattributes.::$DATA', 'gitatt~1', 'gitmod~2', 'gi7eba~1', 'GI7D29~1', 'gi7eb~10', 'gi7d2~10', 'gi7d~100', 'g~100000', '~1000000', 'gi7eba~12'].map((name) => [name, (d) => writeFileSync(path.join(d, name), ''), /has a part git reads/]),
  ['.gitattributes', (d) => writeFileSync(path.join(d, '.gitattributes'), ''), /has a part git reads/],
  ['.GitModules', (d) => writeFileSync(path.join(d, '.GitModules'), ''), /has a part git reads/],
  ['names that differ in case', (d) => writeFileSync(path.join(d, 'INDEX.html'), ''), /are one name on some file systems/],
  ['names that differ in Unicode form', (d) => { writeFileSync(path.join(d, '\u00e9'), ''); writeFileSync(path.join(d, 'e\u0301'), ''); }, /are one name/],
  ['names that differ in the order of combining marks', (d) => { writeFileSync(path.join(d, '\u03b1\u0345\u0301'), ''); writeFileSync(path.join(d, '\u03b1\u0301\u0345'), ''); }, /are one name/],
  ['names that are one in upper case', (d) => { writeFileSync(path.join(d, 'stra\u00dfe'), ''); writeFileSync(path.join(d, 'STRASSE'), ''); }, /are one name/],
  ['capital sharp s beside sharp s', (d) => { writeFileSync(path.join(d, 'STRA\u1e9eE'), ''); writeFileSync(path.join(d, 'stra\u00dfe'), ''); }, /are one name/],
  ['a newline in a name', (d) => writeFileSync(path.join(d, 'x\n::set-output name=a::b'), ''), /control character/],
  ...['\u0001', '\t', '\r', '\u001f', '\u007f', '\u0085', '\u009f', '\u2028', '\u2029'].map((c) => [`U+${c.charCodeAt(0).toString(16)} in a name`, (d) => writeFileSync(path.join(d, `x${c}y`), ''), /control character/]),
  ['a stream name', (d) => writeFileSync(path.join(d, 'index.html::$DATA'), ''), /"index\.html::\$DATA" has a colon/],
  ['a backslash in a name', (d) => writeFileSync(path.join(d, '..\\x'), ''), /a backslash/],
  ['a legacy command in a name', (d) => writeFileSync(path.join(d, '##[add-path]x'), ''), /"##\["/],
  ['a name of three dots', (d) => writeFileSync(path.join(d, '...'), ''), /only dots/],
  ['a name that is not UTF-8', (d) => writeFileSync(Buffer.concat([Buffer.from(`${d}/`), Buffer.from([0xff, 0xfe])]), ''), /"ÿþ" in the artifact is not UTF-8/],
]) {
  test(`refuses ${label}`, () => {
    const s = setup();
    make(s.dir);
    refused(run(s), pattern);
  });
}

test('refuses a socket', async () => {
  const s = setup();
  const server = createServer();
  await new Promise((resolve) => server.listen(path.join(s.dir, 's'), resolve));
  try {
    refused(run(s), /"s" is not a plain file or folder/);
  } finally {
    server.close();
  }
});

test('ARTIFACT_DIR must be a real folder below RUNNER_TEMP that holds a file', () => {
  const s = setup();
  const empty = path.join(s.temp, 'empty');
  mkdirSync(path.join(empty, 'sub'), { recursive: true });
  symlinkSync(s.dir, path.join(s.temp, 'link'));
  mkdirSync(path.join(s.dir, 'sub'));
  writeFileSync(path.join(s.dir, 'sub/f'), '');
  mkdirSync(path.join(s.temp, '_runner_file_commands'));
  mkdirSync(path.join(s.temp, '_github_workflow'));
  for (const [dir, pattern] of [
    ['', /ARTIFACT_DIR is not set/],
    ['in', /absolute path/],
    [`${s.dir}\n`, /control character/],
    [s.temp, /not RUNNER_TEMP itself/],
    [`${s.temp}/in/..`, /must be a plain path/],
    [`${s.dir}/`, /must be a plain path/],
    [path.dirname(s.temp), /below RUNNER_TEMP/],
    [`${s.temp}-other`, /below RUNNER_TEMP/],
    [path.join(s.temp, '_runner_file_commands'), /below RUNNER_TEMP/],
    [path.join(s.temp, '_github_workflow'), /the runner's own folders/],
    [path.join(s.temp, 'missing'), /is not a folder/],
    [path.join(s.dir, 'index.html'), /is not a folder/],
    [path.join(s.temp, 'link'), /is not a folder/],
    [path.join(s.temp, 'link/sub'), /goes through a symbolic link/],
    [empty, /holds no files/],
  ]) {
    refused(run({ ...s, dir }), pattern);
  }
  refused(run(s, { RUNNER_TEMP: '' }), /RUNNER_TEMP is not set/);
});

test('a symlinked RUNNER_TEMP still works', () => {
  const s = setup();
  const link = `${s.temp}-link`;
  symlinkSync(s.temp, link);
  assert.equal(run({ ...s, temp: link, dir: path.join(link, 'in') }).status, 0);
});

test('unpacks a plain archive into a new folder and names it in GITHUB_OUTPUT', () => {
  const tar = tarOf(entry('./', { type: '5' }), entry('./a/b.txt', { data: 'x'.repeat(600) }), entry('./a/', { type: '5' }), entry('run', { mode: 0o755, data: '1', type: '\0' }), entry('c.txt', { prefix: 'deep/er' }));
  for (const [name, bytes] of [['site.tar', tar], ['site.tgz', gzipSync(tar)], ['site.tar.gz', gzipSync(tar)]]) {
    const { r, made, temp, output } = unpackCase(bytes, name);
    assert.equal(r.status, 0, r.err);
    assert.equal(made.length, 1);
    const out = path.join(temp, made[0]);
    assert.equal(readFileSync(output, 'utf8'), `dir=${out}\n`);
    assert.equal(readFileSync(path.join(out, 'a/b.txt'), 'utf8'), 'x'.repeat(600));
    assert.equal(existsSync(path.join(out, 'deep/er/c.txt')), true);
    assert.equal(statSync(path.join(out, 'run')).mode & 0o111, 0o111);
    assert.equal(statSync(path.join(out, 'a/b.txt')).mode & 0o111, 0);
    assert.match(r.out, /Checked and unpacked 3 file\(s\)/);
  }
});

test('reads what GNU tar writes by default and as ustar', () => {
  const src = setup();
  mkdirSync(path.join(src.dir, 'sub'));
  writeFileSync(path.join(src.dir, 'sub/f'), 'data');
  for (const format of ['gnu', 'ustar']) {
    const tar = execFileSync('tar', [`--format=${format}`, '-C', src.dir, '-czf', '-', '.']);
    const { r } = unpackCase(tar, 'site.tgz');
    assert.equal(r.status, 0, `${format}: ${r.err}`);
  }
});

for (const [label, tar, pattern] of [
  ['../x', tarOf(entry('../x')), /not a plain relative path/],
  ['a/../../x', tarOf(entry('a/../../x')), /not a plain relative path/],
  ['/x', tarOf(entry('/x')), /not a plain relative path/],
  ['.. in the prefix', tarOf(entry('x', { prefix: '..' })), /not a plain relative path/],
  ['a symlink', tarOf(entry('l', { type: '2', link: '/etc' })), /entry "l" is a symbolic link/],
  ['a hard link', tarOf(entry('a'), entry('l', { type: '1', link: 'a' })), /entry "l" is a hard link/],
  ...['3', '4'].map((type) => [`a device (${type})`, tarOf(entry('d', { type })), /entry "d" is a device/]),
  ...['7', 'S', 'g', 'D', 'V', 'A'].map((type) => [`type ${type}`, tarOf(entry('d', { type })), /entry "d" is of type/]),
  ['a path 65 folders deep', tarOf(entry(`${'a/'.repeat(30)}a`, { prefix: `${'a/'.repeat(33)}a` })), /more than 64 folders deep/],
  ['a FIFO', tarOf(entry('d', { type: '6' })), /entry "d" is a FIFO/],
  ['a pax header', tarOf(entry('x', { type: 'x', data: '12 path=/x\n' }), entry('a')), /--format=ustar/],
  ['a GNU long name', tarOf(entry('././@LongLink', { type: 'L', data: 'x' }), entry('a')), /--format=ustar/],
  ['the same file twice', tarOf(entry('a'), entry('a')), /more than once/],
  ['./ twice', tarOf(entry('./', { type: '5' }), entry('./', { type: '5' }), entry('a')), /"\.\/" is in the archive more than once/],
  ['a folder twice after a file in it', tarOf(entry('a/b'), entry('a/', { type: '5' }), entry('a/', { type: '5' })), /more than once/],
  ['a last block that is not whole and not zero', Buffer.concat([tarOf(entry('a')), Buffer.from('\0\0x')]), /data after its end/],
  ['./a after a', tarOf(entry('a'), entry('./a')), /more than once/],
  ['the same folder twice', tarOf(entry('a/', { type: '5' }), entry('a', { type: '5' }), entry('a/b')), /more than once/],
  ['a file that is also a folder', tarOf(entry('a'), entry('a/b')), /more than once/],
  ['a folder that is also a file', tarOf(entry('a/b'), entry('a')), /more than once/],
  ['names that differ in case', tarOf(entry('A/x'), entry('a/y')), /one name on some file systems/],
  ['a stream name', tarOf(entry('a'), entry('a::$DATA')), /has a colon in its name/],
  ['.git/config', tarOf(entry('.git/config')), /part git reads/],
  ['a setuid file', tarOf(entry('a', { mode: 0o4755 })), /setuid or setgid/],
  ['a file name with a trailing slash', tarOf(entry('a/')), /not a plain relative path/],
  ['a folder with data', tarOf(entry('a/', { type: '5', data: 'x' })), /folder with data/],
  ['a link name on a plain file', tarOf(entry('a', { link: 'b' })), /has a link name/],
  ['bytes after the end of a name', tarOf(entry('a', { patch: (h) => h.write('x', 50) })), /after the end of its name/],
  ['a base-256 size', tarOf(entry('a', { patch: (h) => { h[124] = 0x80; } })), /size that is not octal/],
  ['GNU extra fields', tarOf(entry('a', { magic: 'ustar  \0', prefix: 'x' })), /GNU tar header uses its extra fields/],
  ['a header with no magic', tarOf(entry('a', { magic: '' })), /neither ustar nor GNU/],
  ['a wrong checksum', (() => { const t = tarOf(entry('a')); t[0] = 0x62; return t; })(), /wrong checksum/],
  ['no end block', entry('a'), /ends early/],
  ['a file cut short', entry('a', { size: 5000 }), /ends inside "a"/],
  ['data after the end', Buffer.concat([tarOf(entry('a')), entry('../x')]), /data after its end/],
  ['no files', tarOf(entry('a/', { type: '5' })), /holds no files/],
]) {
  test(`an archive with ${label} is refused`, () => {
    if (label === 'no files') refused(unpackCase(tar).r, pattern);
    else refusedArchive(tar, pattern);
  });
}

test('an archive is limited in the files and folders it makes, named or only implied', () => {
  // b/c/ is named by an entry of its own, b only by what is in it: 5 paths.
  const tar = tarOf(entry('b/c/', { type: '5' }), ...[0, 1, 2].map((i) => entry(`b/c/${i}`)));
  assert.equal(readTar(tar, 5).length, 4);
  assert.throws(() => readTar(tar, 4), /makes more than 4 files and folders/);
  // The default: 1,600 entries of 64 parts each make 102,400 paths, 1,500 make 96,000.
  const deep = (n) => tarOf(...Array.from({ length: n }, (_, i) => entry(`${'a/'.repeat(48)}a`, { prefix: `${i}${'/a'.repeat(14)}` })));
  assert.equal(readTar(deep(1500)).length, 1500);
  assert.throws(() => readTar(deep(1600)), /makes more than 100000 files and folders/);
});

test('an archive over 1 GiB is refused by its size, before it is read', () => {
  const s = setup();
  for (const name of ['big.tar', 'big.tgz']) {
    writeFileSync(path.join(s.dir, name), gzipSync(tarOf(entry('a'))));
    truncateSync(path.join(s.dir, name), 2 ** 30 + 1);
    refused(run(s, { ARTIFACT_ARCHIVE: name }), /archive is larger than 1073741824 bytes/);
  }
});

test('names that only look alike pass', () => {
  const s = setup();
  for (const name of ['s\u0131k.html', 'sik.html', '~1', 'g~1', '\u65e5\u672c.md']) writeFileSync(path.join(s.dir, name), '');
  assert.equal(run(s).status, 0, run(s).err);
});

test('a byte order mark at the start of a name is kept', () => {
  const { r } = unpackCase(tarOf(entry(Buffer.from('\ufeffa').toString('latin1'))));
  assert.equal(r.status, 0, r.err);
  const s = setup();
  writeFileSync(path.join(s.dir, '\ufeffb'), '');
  assert.equal(run(s).status, 0);
});

test('a refused name is shown with invisible and direction characters escaped', () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'x\u200b\u200f\u202e\u2060\u206f\ufeff\u009b'), '');
  refused(run(s), /"x\\u200b\\u200f\\u202e\\u2060\\u206f\\ufeff\\u009b" has a control character/);
});

test('data after the gzip end is refused, also behind zeros', () => {
  const good = gzipSync(tarOf(entry('a')));
  const second = gzipSync(tarOf(entry('../x')));
  for (const [tail, pattern] of [[Buffer.concat([Buffer.alloc(16), second]), /after its gzip end/], [Buffer.from('junk'), /incorrect header check/], [second, /data after its end/]]) {
    const { r, made } = unpackCase(Buffer.concat([good, tail]), 'site.tgz');
    refused(r, pattern);
    assert.deepEqual(made, []);
  }
});

test('the unpacked folder is walked again before it is named in GITHUB_OUTPUT', () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'site.tar'), tarOf(entry('a')));
  // Stands in for a file system that does not keep names as written: a link appears beside the unpacked file.
  let lines = 0;
  const err = (() => {
    try {
      main({ RUNNER_TEMP: s.temp, ARTIFACT_DIR: s.dir, GITHUB_OUTPUT: s.output, ARTIFACT_ARCHIVE: 'site.tar' }, () => { lines += 1; }, (file, temp) => {
        const out = unpack(file, temp);
        symlinkSync('/etc', path.join(out, 'l'));
        return out;
      });
    } catch (error) {
      return error;
    }
    return undefined;
  })();
  assert.match(String(err), /"l" is a symbolic link/);
  assert.equal(lines, 1);
  assert.equal(existsSync(s.output), false);
});

test('a broken gzip and one that unpacks too large are refused', () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'a.tgz'), Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('junk')]));
  assert.equal(run(s, { ARTIFACT_ARCHIVE: 'a.tgz' }).status, 1);
  const tar = tarOf(entry('a', { data: 'x'.repeat(4096) }));
  for (const [name, bytes] of [['b.tgz', gzipSync(tar)], ['b.tar', tar]]) {
    const file = path.join(s.dir, name);
    writeFileSync(file, bytes);
    assert.throws(() => unpack(file, s.temp, tar.length - 1), /larger than/);
    assert.deepEqual(readdirSync(s.temp), ['in'], 'nothing was unpacked');
    unpack(file, mkdtempSync(path.join(tmpdir(), 'verify-artifacts-')), tar.length);
  }
});

test('an empty ARTIFACT_ARCHIVE is refused, and only an unset one means no archive', () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'site.tar'), tarOf(entry('../x')));
  refused(run(s, { ARTIFACT_ARCHIVE: '' }), /ARTIFACT_ARCHIVE is set but empty/);
  refused(runCli(s, { ARTIFACT_ARCHIVE: '' }), /ARTIFACT_ARCHIVE is set but empty/);
  assert.equal(run(s).status, 0);
});

test('a command-line argument is refused before anything is checked', () => {
  const s = setup();
  const r = spawnSync(process.execPath, [SCRIPT, s.dir], { encoding: 'utf8', env: { PATH: process.env.PATH, ...envOf(s) } });
  refused({ status: r.status, out: r.stdout, err: r.stderr }, /takes no arguments/);
  assert.equal(r.stdout, '');
});

test('an archive with + in its name, as npm pack writes for a version with build data', () => {
  const { r } = unpackCase(tarOf(entry('package/a')), 'x-y-1.0.0+b.tar');
  assert.equal(r.status, 0, r.err);
});

test('every archive error names the archive', () => {
  const whole = gzipSync(tarOf(entry('a')));
  for (const bytes of [whole.subarray(0, whole.length - 12), tarOf(entry('a', { patch: (h) => h.write('9', 100) })), tarOf(entry('a:b'))]) {
    refused(unpackCase(bytes, 'site.tgz').r, /^::error::site\.tgz: ./);
  }
});

test('an error in the unpacked folder names the archive too', () => {
  const s = setup();
  const out = path.join(s.temp, 'verified-x');
  mkdirSync(path.join(out, '.git'), { recursive: true });
  assert.throws(() => main({ ...envOf(s), ARTIFACT_ARCHIVE: 'site.tar' }, () => {}, () => out), /^Error: site\.tar: "\.git" has a part/);
});

test('a RUNNER_TEMP that does not exist gives a plain message', () => {
  const s = setup();
  refused(run({ ...s, temp: path.join(s.temp, 'none') }), /ARTIFACT_DIR/);
});

test('a setgid RUNNER_TEMP is named, not the artifact', () => {
  const s = setup();
  chmodSync(s.temp, 0o2755);
  refused(run(s), /RUNNER_TEMP itself has the setgid bit/);
});

test('ARTIFACT_ARCHIVE is a plain file name, and GITHUB_OUTPUT must be set', () => {
  const s = setup();
  for (const name of ['../x.tar', 'a/b.tar', '/x.tar', '-x.tar', 'x.zip', 'x.tar\n']) refused(run(s, { ARTIFACT_ARCHIVE: name }), /ARTIFACT_ARCHIVE ".+" must be/);
  refused(run(s, { ARTIFACT_ARCHIVE: 'missing.tar' }), /missing\.tar: no such file in ARTIFACT_DIR/);
  mkdirSync(path.join(s.dir, 'd.tar'));
  symlinkSync('nowhere', path.join(s.temp, 'l.tar'));
  refused(run(s, { ARTIFACT_ARCHIVE: 'd.tar' }), /d\.tar: not a file/);
  assert.throws(() => unpack(path.join(s.temp, 'l.tar'), s.temp), /not a file/);
  refused(run(s, { ARTIFACT_ARCHIVE: 'x.tar', GITHUB_OUTPUT: '' }), /GITHUB_OUTPUT is not set/);
});
