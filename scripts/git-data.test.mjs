// git-data.mjs commits a folder through the REST git-data API. A local stub
// server stands in for api.github.com (.github#450).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { main, readInputs } from './git-data.mjs';
import { runnerCommands } from './workflow-command.mjs';

const SCRIPT = fileURLToPath(new URL('./git-data.mjs', import.meta.url));
const TOKEN = 'ghs_FAKEtoken.for-tests_1';
const sha1 = (...parts) => parts.reduce((h, p) => h.update(p), createHash('sha1')).digest('hex');
const BASE_TREE = sha1('base tree');
const BASE = sha1('base');
const OTHER = sha1('other');

const cleanups = [];
test.after(() => cleanups.forEach((fn) => fn()));

/** A stub GitHub with one branch at BASE. hook(call) may answer first: { status, body, headers } or 'drop'. */
async function github({ refs = { 'heads/main': BASE }, hook = () => undefined } = {}) {
  const gh = { calls: [], refs: { ...refs }, commits: { [BASE]: { sha: BASE, message: 'base', tree: { sha: BASE_TREE }, parents: [] } }, trees: { [BASE_TREE]: {} }, hook };
  const answer = ({ method, route, body }) => {
    const refAnswer = (ref) => ({ ref: `refs/${ref}`, object: { type: 'commit', sha: gh.refs[ref] } });
    if (method === 'GET' && route.startsWith('git/ref/')) {
      const ref = route.slice(8);
      return gh.refs[ref] ? [200, refAnswer(ref)] : [404, { message: 'Not Found' }];
    }
    if (method === 'GET' && route.startsWith('git/commits/')) {
      const commit = gh.commits[route.slice(12)];
      return commit ? [200, commit] : [404, { message: 'Not Found' }];
    }
    if (route === 'git/blobs') {
      const bytes = Buffer.from(body.content, body.encoding);
      return [201, { sha: sha1(`blob ${bytes.length}\0`, bytes) }];
    }
    if (route === 'git/trees') {
      const before = gh.trees[body.base_tree];
      const files = { ...before };
      for (const e of body.tree) files[e.path] = `${e.mode} ${e.type} ${e.sha}`;
      const text = JSON.stringify(Object.entries(files).sort());
      const sha = text === JSON.stringify(Object.entries(before).sort()) ? body.base_tree : sha1(text);
      gh.trees[sha] = files;
      return [201, { sha }];
    }
    if (route === 'git/commits') {
      const sha = sha1(JSON.stringify(body), String(gh.calls.length));
      gh.commits[sha] = { sha, message: body.message, tree: { sha: body.tree }, parents: body.parents.map((p) => ({ sha: p })) };
      return [201, gh.commits[sha]];
    }
    if (method === 'PATCH' && route.startsWith('git/refs/')) {
      const ref = route.slice(9);
      let at = body.sha;
      while (at && at !== gh.refs[ref]) at = gh.commits[at]?.parents[0]?.sha;
      if (!at && !body.force) return [422, { message: 'Update is not a fast forward' }];
      gh.refs[ref] = body.sha;
      return [200, refAnswer(ref)];
    }
    if (route === 'git/refs') {
      const ref = body.ref.slice(5);
      if (gh.refs[ref]) return [422, { message: 'Reference already exists' }];
      gh.refs[ref] = body.sha;
      return [201, refAnswer(ref)];
    }
    return [500, { message: `unexpected ${method} ${route}` }];
  };
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const call = { method: req.method, url: req.url, route: req.url.replace('/repos/singleton-sd/site/', ''), auth: req.headers.authorization, body: text ? JSON.parse(text) : undefined };
    gh.calls.push(call);
    const planned = gh.hook(call, gh, answer);
    if (planned === 'drop') return req.socket.destroy();
    const [status, body, headers] = planned ?? answer(call);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    return res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });
  gh.origin = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  gh.did = (method) => gh.calls.filter((c) => c.method === method).map((c) => c.route);
  return gh;
}

function folder(files = { 'index.html': 'hi', 'assets/app.js': 'x' }) {
  const temp = mkdtempSync(path.join(tmpdir(), 'git-data-'));
  cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'in');
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return { temp, dir, output: path.join(temp, 'output') };
}
const envOf = (f, env) => ({ GH_TOKEN: TOKEN, GITHUB_REPOSITORY: 'singleton-sd/site', RUNNER_TEMP: f.temp, ARTIFACT_DIR: f.dir, GITHUB_OUTPUT: f.output, TARGET_BRANCH: 'main', BASE_SHA: BASE, COMMIT_MESSAGE: 'chore(release): v1.2.3', ...env });

/** main() against the stub: { error, log, waits, output }. */
async function run(gh, env, f = folder()) {
  const log = [];
  const waits = [];
  let error;
  try {
    await main(envOf(f, env), {
      log: (line) => log.push(line),
      wait: async (s) => { waits.push(s); },
      fetch: (url, options) => {
        assert.ok(url.startsWith('https://api.github.com/repos/singleton-sd/site/'), url);
        assert.ok(options.signal instanceof AbortSignal, 'every request has a time limit');
        return fetch(url.replace('https://api.github.com', gh.origin), options);
      },
    });
  } catch (caught) {
    error = caught.message;
  }
  let output;
  try { output = readFileSync(f.output, 'utf8'); } catch { output = ''; }
  assert.ok(!`${error}${log.join('\n')}${output}`.includes(TOKEN), 'the token must never be shown');
  return { error, log: log.join('\n'), waits, output };
}

test('a folder becomes blobs, a tree, a commit and one ref update that is not forced', async () => {
  const gh = await github();
  const f = folder();
  chmodSync(path.join(f.dir, 'assets/app.js'), 0o755);
  const r = await run(gh, {}, f);
  assert.equal(r.error, undefined);
  const writes = gh.calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes.map((c) => `${c.method} ${c.route}`), ['POST git/blobs', 'POST git/blobs', 'POST git/trees', 'POST git/commits', 'PATCH git/refs/heads/main']);
  assert.deepEqual(writes[2].body, {
    base_tree: BASE_TREE,
    tree: [
      { path: 'assets/app.js', mode: '100755', type: 'blob', sha: sha1('blob 1\0x') },
      { path: 'index.html', mode: '100644', type: 'blob', sha: sha1('blob 2\0hi') },
    ],
  });
  const head = gh.refs['heads/main'];
  assert.deepEqual(writes[3].body, { message: 'chore(release): v1.2.3', tree: gh.commits[head].tree.sha, parents: [BASE] });
  assert.deepEqual(writes[4].body, { sha: head, force: false });
  assert.equal(r.output, `commit=${head}\npushed=true\n`);
  assert.ok(gh.calls.every((c) => c.auth === `Bearer ${TOKEN}`));
});

test('the tag comes after the branch, on the same commit', async () => {
  const gh = await github();
  assert.equal((await run(gh, { RELEASE_TAG: 'lib-v1.2.3' })).error, undefined);
  assert.deepEqual(gh.calls.at(-2).route, 'git/refs/heads/main');
  assert.deepEqual(gh.calls.at(-1).body, { ref: 'refs/tags/lib-v1.2.3', sha: gh.refs['heads/main'] });
});

test('bytes are sent unchanged, and equal files once', async () => {
  const gh = await github();
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  await run(gh, {}, folder({ a: bytes, 'v1/a': bytes }));
  const blobs = gh.calls.filter((c) => c.route === 'git/blobs');
  assert.deepEqual(blobs.map((c) => c.body), [{ content: bytes.toString('base64'), encoding: 'base64' }]);
  assert.deepEqual(Object.keys(gh.trees[gh.commits[gh.refs['heads/main']].tree.sha]), ['a', 'v1/a']);
});

test('MAX_FILES_PER_COMMIT makes a chain of commits and still one ref update', async () => {
  const gh = await github();
  const r = await run(gh, { MAX_FILES_PER_COMMIT: '2', RELEASE_TAG: 'v1.2.3' }, folder({ a: '1', b: '2', c: '3', d: '4', e: '5' }));
  assert.equal(r.error, undefined);
  assert.deepEqual(gh.calls.filter((c) => c.route === 'git/trees').map((c) => c.body.tree.length), [2, 2, 1]);
  const made = gh.calls.filter((c) => c.route === 'git/commits').map((c) => c.body);
  assert.deepEqual(made.map((c) => c.message), ['chore(release): v1.2.3 (part 1 of 3)', 'chore(release): v1.2.3 (part 2 of 3)', 'chore(release): v1.2.3']);
  assert.deepEqual(made[0].parents, [BASE]);
  assert.equal(gh.did('PATCH').length, 1);
  assert.equal(gh.refs['tags/v1.2.3'], gh.refs['heads/main']);
  assert.equal(Object.keys(gh.trees[made[2].tree]).length, 5);
  const again = await run(gh, { MAX_FILES_PER_COMMIT: '2', RELEASE_TAG: 'v1.2.3' }, folder({ a: '1', b: '2', c: '3', d: '4', e: '5' }));
  assert.equal(again.error, undefined);
  assert.match(again.output, /pushed=false/);
  assert.equal(gh.did('PATCH').length, 1);
});

test('files the branch already has: no commit, and the tag goes on BASE_SHA', async () => {
  const gh = await github();
  gh.trees[BASE_TREE] = { a: `100644 blob ${sha1('blob 1\x001')}` };
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' }, folder({ a: '1' }));
  assert.equal(r.error, undefined);
  assert.deepEqual(gh.refs, { 'heads/main': BASE, 'tags/v1.2.3': BASE });
  assert.ok(!gh.did('POST').includes('git/commits'));
  assert.equal(r.output, `commit=${BASE}\npushed=false\n`);
});

test('a branch that moved before the run is left alone, with no tag', async () => {
  for (const refs of [{ 'heads/main': OTHER }, {}]) {
    const gh = await github({ refs });
    gh.commits[OTHER] = { sha: OTHER, message: 'someone else', tree: { sha: sha1('t') }, parents: [{ sha: BASE }] };
    const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
    assert.match(r.error, /^main is at .*, not at BASE_SHA .*no tag was made/);
    assert.deepEqual(gh.refs, refs);
    assert.ok(gh.did('POST').length === 0 && gh.did('PATCH').length === 0, 'nothing is uploaded first');
    assert.equal(r.output, '');
  }
});

test('a branch that moves during the run: the update is refused, and there is no tag', async () => {
  const gh = await github({ hook: (call, g) => { if (call.method === 'PATCH') g.refs['heads/main'] = OTHER; } });
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.match(r.error, new RegExp(`^main moved during this run and is at ${OTHER}, not at BASE_SHA .*No tag was made`));
  assert.deepEqual(gh.refs, { 'heads/main': OTHER });
});

test('an update GitHub refuses for another reason, such as a rule on the branch, says that reason', async () => {
  const gh = await github({ hook: (call) => (call.method === 'PATCH' ? [422, { message: 'Repository rule violations found' }] : undefined) });
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.match(r.error, /^PATCH git\/refs\/heads\/main failed with 422: Repository rule violations found/);
  assert.deepEqual(gh.refs, { 'heads/main': BASE });
});

test('a tag that is somewhere else stops the run before anything moves', async () => {
  const gh = await github({ refs: { 'heads/main': BASE, 'tags/v1.2.3': OTHER } });
  assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3' })).error, /tag v1\.2\.3 already exists, at .*This run changed nothing: main is at/);
  assert.deepEqual(gh.refs, { 'heads/main': BASE, 'tags/v1.2.3': OTHER });
  assert.deepEqual(gh.did('POST'), [], 'nothing is uploaded first');
});

test('a GITHUB_OUTPUT that cannot be written stops the run before any request', async () => {
  const gh = await github();
  const f = folder();
  f.output = f.dir;
  await assert.rejects(main(envOf(f), { log: () => {}, wait: async () => {}, fetch: async () => { throw new Error('no request expected'); } }), /EISDIR/);
  assert.equal(gh.calls.length, 0);
});

test('a tag already at BASE_SHA stops a run that would move the branch', async () => {
  const refs = { 'heads/main': BASE, 'tags/v1.2.3': BASE };
  const gh = await github({ refs });
  assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3' })).error, /tag v1\.2\.3 already exists/);
  assert.deepEqual(gh.refs, refs);
});

test('a tag someone else makes during the run is named, not moved', async () => {
  const gh = await github({ hook: (call, g) => { if (call.route === 'git/refs') g.refs['tags/v1.2.3'] = OTHER; } });
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.match(r.error, new RegExp(`someone else made the tag v1\\.2\\.3, at ${OTHER}`));
  assert.doesNotMatch(r.error, /Run this again/);
  assert.equal(gh.refs['tags/v1.2.3'], OTHER);
});

test('a re-run stops when the tag is on another commit by then', async () => {
  const gh = await github();
  await run(gh);
  const head = gh.refs['heads/main'];
  gh.refs['tags/v1.2.3'] = OTHER;
  const posts = gh.did('POST').length;
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.match(r.error, new RegExp(`tag v1\\.2\\.3 already exists, at ${OTHER}.*main is at ${head}`));
  assert.equal(gh.did('POST').length, posts);
});

test('a tag that may have been made is never reported as not made', async () => {
  let landed = false;
  const down = await github({ hook: (call, g, answer) => {
    if (call.route === 'git/refs' && !landed) landed = Boolean(answer(call));
    return landed ? [503, { message: 'down' }] : undefined;
  } });
  // Someone else makes an annotated tag during the run.
  const annotated = await github({ hook: (call, g) => {
    if (call.route === 'git/refs') g.annotated = true;
    return g.annotated && call.route === 'git/ref/tags/v1.2.3' ? [200, { ref: 'refs/tags/v1.2.3', object: { type: 'tag', sha: OTHER } }] : g.annotated ? [422, { message: 'Reference already exists' }] : undefined;
  } });
  for (const [gh, why] of [[down, /503: down/], [annotated, /not a plain ref to a commit/]]) {
    const { error } = await run(gh, { RELEASE_TAG: 'v1.2.3' });
    assert.match(error, new RegExp(`^main is at ${gh.refs['heads/main']}, but this run can't tell whether the tag v1\\.2\\.3 was made: look at it`));
    assert.match(error, why);
    assert.doesNotMatch(error, /was not made/);
  }
});

test('an update that may have landed is never reported as nothing changed', async () => {
  // It lands, its answer is lost, and someone pushes on top of it.
  const pushed = await github({ hook: (call, g, answer) => {
    if (call.method !== 'PATCH' || g.refs['heads/main'] !== BASE) return undefined;
    answer(call);
    g.refs['heads/main'] = OTHER;
    return 'drop';
  } });
  const r = await run(pushed, { RELEASE_TAG: 'v1.2.3' });
  const ours = Object.keys(pushed.commits).at(-1);
  assert.match(r.error, new RegExp(`moved during this run and is at ${OTHER}.*This run's commit ${ours} is below it if`));
  // It lands, and nothing answers any more.
  let landed = false;
  const down = await github({ hook: (call, g, answer) => {
    if (call.method === 'PATCH' && !landed) landed = Boolean(answer(call));
    return landed ? [503, { message: 'down' }] : undefined;
  } });
  const d = await run(down, { RELEASE_TAG: 'v1.2.3' });
  assert.match(d.error, new RegExp(`^main may be at this run's commit ${down.refs['heads/main']}: look at it .*PATCH .*503: down`));
  for (const { error } of [r, d]) assert.doesNotMatch(error, /Nothing was changed/);
});

test('the token is not shown when the cause of a network error quotes it', async () => {
  const fail = async () => { throw new Error('fetch failed', { cause: new Error(`bad header ${TOKEN}`) }); };
  await assert.rejects(main(envOf(folder()), { log: () => {}, wait: async () => {}, fetch: fail }), (error) => {
    assert.match(error.message, /fetch failed \(bad header \*\*\*\)/);
    return true;
  });
});

test('a run that stopped between the branch and the tag is finished by the next one', async () => {
  let broken = true;
  const gh = await github({ hook: (call) => (broken && call.route === 'git/refs' ? [500, { message: 'no' }] : undefined) });
  const first = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  const head = gh.refs['heads/main'];
  assert.match(first.error, new RegExp(`main is at ${head}, but the tag v1\\.2\\.3 was not made\\. Run this again`));
  broken = false;
  // Other files, or another message, are not the same input.
  assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3' }, folder({ a: '1' }))).error, /not at BASE_SHA/);
  assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3', COMMIT_MESSAGE: 'other' })).error, /not at BASE_SHA/);
  assert.equal(gh.refs['tags/v1.2.3'], undefined);
  const second = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.equal(second.error, undefined);
  assert.equal(gh.refs['heads/main'], head);
  assert.equal(gh.refs['tags/v1.2.3'], head);
  assert.equal(second.output, `commit=${head}\npushed=false\n`);
  assert.equal((await run(gh, { RELEASE_TAG: 'v1.2.3' })).error, undefined);
});

test('the same files and message on another parent are not an earlier run', async () => {
  const gh = await github();
  await run(gh);
  const ours = gh.commits[gh.refs['heads/main']];
  for (const parents of [[{ sha: OTHER }], [{ sha: BASE }, { sha: OTHER }]]) {
    gh.commits[OTHER] = { ...ours, sha: OTHER, parents };
    gh.refs['heads/main'] = OTHER;
    assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3' })).error, /not at BASE_SHA/);
  }
});

test('a write whose answer is lost is not repeated as a failure', async () => {
  for (const lost of ['PATCH', 'git/refs']) {
    let drops = 1;
    const gh = await github({ hook: (call, g, answer) => {
      if (drops > 0 && (call.method === lost || call.route === lost)) {
        drops -= 1;
        answer(call);
        return 'drop';
      }
      return undefined;
    } });
    const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.waits, [1]);
    assert.equal(gh.refs['tags/v1.2.3'], gh.refs['heads/main']);
  }
});

test('an update that landed counts, even when no answer to it ever arrives', async () => {
  const gh = await github({ hook: (call, g, answer) => {
    if (call.method !== 'PATCH' && call.route !== 'git/refs') return undefined;
    answer(call);
    return 'drop';
  } });
  const r = await run(gh, { RELEASE_TAG: 'v1.2.3' });
  assert.equal(r.error, undefined);
  assert.equal(gh.refs['tags/v1.2.3'], gh.refs['heads/main']);
  assert.match(r.output, /pushed=true/);
});

test('403, 5xx and network errors are retried a few times, then the run fails', async () => {
  for (const [planned, shown] of [[[403, { message: `Bad ${TOKEN}` }], /failed with 403: Bad \*\*\* \(after 4 attempts\)/], [[502, '<html>\n::add-mask::x'], /failed with 502: <html>\\u000a::add-mask::x \(after 4/], ['drop', /git\/blobs failed: .*\(after 4 attempts\)/]]) {
    const gh = await github({ hook: (call) => (call.route === 'git/blobs' ? planned : undefined) });
    const r = await run(gh);
    assert.match(r.error, shown);
    assert.deepEqual(r.waits, [1, 4, 15]);
    assert.equal(gh.did('POST').length, 4);
    assert.deepEqual(gh.refs, { 'heads/main': BASE });
  }
  let fails = 2;
  const gh = await github({ hook: (call) => (call.route === 'git/trees' && fails-- > 0 ? [503, {}] : undefined) });
  assert.equal((await run(gh)).error, undefined);
});

test('a rate limit waits as long as GitHub asks, up to ten minutes', async () => {
  const soon = () => String(Math.floor(Date.now() / 1000) + 30);
  for (const [status, headers, message, check] of [
    [403, () => ({ 'retry-after': '7' }), 'x', (w) => w === 7],
    [429, () => ({}), 'x', (w) => w === 60],
    [403, () => ({}), 'You have exceeded a secondary rate limit', (w) => w === 60],
    [403, () => ({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': soon() }), 'x', (w) => w >= 29 && w <= 32],
  ]) {
    let fails = 1;
    const gh = await github({ hook: (call) => (call.route === 'git/blobs' && fails-- > 0 ? [status, { message }, headers()] : undefined) });
    const r = await run(gh);
    assert.equal(r.error, undefined);
    assert.equal(r.waits.length, 1);
    assert.ok(check(r.waits[0]), String(r.waits));
  }
  const gh = await github({ hook: (call) => (call.route === 'git/blobs' ? [403, { message: 'x' }, { 'retry-after': '3600' }] : undefined) });
  const r = await run(gh);
  assert.match(r.error, /asks to wait 3600 s, over the limit of 600 s/);
  assert.deepEqual(r.waits, []);
  const always = await github({ hook: (call) => (call.route === 'git/blobs' ? [429, { message: 'x' }] : undefined) });
  assert.deepEqual((await run(always)).waits, [60, 120, 240]);
});

test('other errors and a redirect are not retried or followed', async () => {
  for (const [planned, shown] of [[[401, { message: 'Bad credentials' }], /401: Bad credentials/], [[307, { message: 'Moved' }, { location: '/repos/singleton-sd/site/git/elsewhere' }], /307: Moved/]]) {
    const gh = await github({ hook: (call) => (call.route === 'git/blobs' ? planned : undefined) });
    const r = await run(gh);
    assert.match(r.error, shown);
    assert.equal(gh.calls.at(-1).route, 'git/blobs');
    assert.equal(gh.did('POST').length, 1);
  }
});

test('an answer that does not fit stops the run before the branch moves', async () => {
  for (const [route, body, shown] of [
    ['git/blobs', { sha: OTHER }, /GitHub stored index\.html as/],
    ['git/blobs', {}, /answer for a blob has no SHA/],
    ['git/trees', { sha: 'x' }, /answer for a tree has no SHA/],
    ['git/commits', {}, /answer for a commit has no SHA/],
    ['git/ref/heads/main', { ref: 'refs/heads/main2', object: { type: 'commit', sha: BASE } }, /not a plain ref to a commit/],
    ['git/ref/tags/v1.2.3', { ref: 'refs/tags/v1.2.3', object: { type: 'tag', sha: BASE } }, /not a plain ref to a commit/],
  ]) {
    const gh = await github({ hook: (call) => (call.route === route ? [200, body] : undefined) });
    assert.match((await run(gh, { RELEASE_TAG: 'v1.2.3' }, folder({ 'index.html': 'hi' }))).error, shown);
    assert.deepEqual(gh.refs, { 'heads/main': BASE });
  }
});

test('a value outside its format is refused before any request, and not shown', async () => {
  const bad = {
    GH_TOKEN: ['', undefined, 'a b', 'a\nb', '${{ x }}'],
    GITHUB_REPOSITORY: ['', 'site', 'a/b/c', '../x', 'a/..', 'a/.', 'a/b?x', 'a/b\n', '-a/b'],
    TARGET_BRANCH: ['', undefined, 'refs/heads/main', '-x', 'a..b', 'a//b', '/a', 'a/', 'a.lock', 'a.lock/b', '.a', 'a/.b', 'a.', 'a b', 'a:b', 'a?b', 'a%2fb', 'a\n', 'a~1', 'a@{0}'],
    BASE_SHA: ['', undefined, 'main', BASE.slice(1), `${BASE}0`, BASE.toUpperCase(), `${BASE}\n`],
    COMMIT_MESSAGE: ['', undefined, ' x', 'x ', 'a\nb', 'a\rb', 'a\u0085b', 'a\u2028b', 'a\0b', '\ud800', 'x'.repeat(201)],
    RELEASE_TAG: ['', 'v1:refs/heads/main', 'v1', 'v1.2', '1.2.3', 'v01.2.3', 'v1.2.3-rc.1', 'V1.2.3', '-v1.2.3', 'a/v1.2.3', 'v1.2.3\n'],
    MAX_FILES_PER_COMMIT: ['', '0', '-1', '1.5', '01', '1e3', '100000', ' 1'],
  };
  const gh = await github();
  const f = folder();
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      const r = await run(gh, { [name]: value }, f);
      assert.match(r.error ?? 'accepted', new RegExp(`^${name} (is empty|has the wrong format): it must be `), `${name}=${JSON.stringify(value)}`);
    }
  }
  assert.equal(gh.calls.length, 0);
  assert.equal(readInputs(envOf(f, { TARGET_BRANCH: 'release/v1.x_y', COMMIT_MESSAGE: 'é 🎉 [skip ci]', GITHUB_REPOSITORY: 'singleton-sd/.github' })).TARGET_BRANCH, 'release/v1.x_y');
});

test('a folder verify-artifacts refuses, or an empty one, is refused before any request', async () => {
  const gh = await github();
  const link = folder();
  symlinkSync('/etc/passwd', path.join(link.dir, 'l'));
  assert.match((await run(gh, {}, link)).error, /"l"/);
  assert.match((await run(gh, {}, folder({ '.git/config': '' }))).error, /\.git/);
  assert.match((await run(gh, {}, folder({}))).error, /holds no file/);
  // An archive setting in the environment is not this script's.
  assert.equal((await run(gh, { ARTIFACT_ARCHIVE: 'x.tar' })).error, undefined);
});

test('the command line: exit code, one ::error:: line, and no token', async () => {
  const gh = await github({ hook: (call) => (call.route === 'git/blobs' && call.body.content === '' ? [401, { message: `no\n::stop-commands::x ${TOKEN}` }] : undefined) });
  const f = folder();
  // The script talks to api.github.com only, so send its fetch to the stub.
  const route = path.join(f.temp, 'route.mjs');
  writeFileSync(route, `const real = fetch; globalThis.fetch = (url, o) => real(url.replace('https://api.github.com', ${JSON.stringify(gh.origin)}), o);`);
  const cli = (env, args = []) => new Promise((ok) => {
    const child = spawn(process.execPath, ['--import', route, SCRIPT, ...args], { env: { PATH: process.env.PATH, ...envOf(f, env) } });
    const r = { out: '', err: '' };
    child.stdout.on('data', (d) => { r.out += d; });
    child.stderr.on('data', (d) => { r.err += d; });
    child.on('close', (status) => ok({ status, ...r }));
  });
  const good = await cli({ RELEASE_TAG: 'v1.2.3' });
  assert.equal(good.status, 0, good.err);
  assert.equal(good.out, `Checked 2 file(s) in the artifact.\nMoved main from ${BASE} to ${gh.refs['heads/main']} (2 file(s), 1 commit(s)).\nTagged ${gh.refs['heads/main']} as v1.2.3.\n`);
  writeFileSync(path.join(f.dir, 'empty'), '');
  const calls = gh.calls.length;
  for (const [env, args, shown] of [[{}, [], /401: no\\u000a::stop-commands::x \*\*\*\n$/], [{}, ['x'], /takes no arguments/], [{ RELEASE_TAG: 'v1:refs/heads/main' }, [], /RELEASE_TAG has the wrong format/]]) {
    const r = await cli(env, args);
    assert.equal(r.status, 1);
    assert.match(r.err, /^::error::[^\r\n]*\n$/);
    assert.match(r.err, shown);
    assert.deepEqual(runnerCommands(r.out + r.err), ['error']);
    assert.ok(!(r.out + r.err).includes(TOKEN));
  }
  assert.ok(gh.calls.slice(calls).every((c) => c.method === 'GET' || c.route === 'git/blobs'));
});
