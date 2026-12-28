// .github#125: storybook-deploy deploys only the newest release's Storybook.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listTags, newestRelease, parseTag } from './lib-publish-storybook-latest.mjs';

test('parseTag accepts prefix + X.Y.Z only', () => {
  assert.deepEqual(parseTag('v1.2.3', 'v'), [1, 2, 3]);
  assert.deepEqual(parseTag('lib-publish-fixture-v0.10.0', 'lib-publish-fixture-v'), [0, 10, 0]);
  assert.equal(parseTag('v1.2.3-rc.1', 'v'), null);
  assert.equal(parseTag('v1.2', 'v'), null);
  assert.equal(parseTag('v01.2.3', 'v'), null);
  assert.equal(parseTag('x1.2.3', 'v'), null);
  assert.equal(parseTag('v1', 'v'), null);
});

test('the highest tag is the newest; numeric, not lexical, order', () => {
  assert.deepEqual(newestRelease('v1.10.0', ['v1.9.0', 'v1.10.0', 'v1.2.0']), { newest: true, latest: 'v1.10.0' });
  assert.deepEqual(newestRelease('v1.9.0', ['v1.9.0', 'v1.10.0']), { newest: false, latest: 'v1.10.0' });
  assert.deepEqual(newestRelease('v2.0.0', ['v1.99.99', 'v2.0.0']), { newest: true, latest: 'v2.0.0' });
});

test('prereleases, other prefixes and junk never count as newer', () => {
  assert.equal(newestRelease('v1.2.0', ['v1.2.0', 'v1.3.0-rc.1', 'v1', 'v9.0', 'other-v9.9.9']).newest, true);
});

test('a tag missing from the list (not pushed yet) is still compared', () => {
  assert.equal(newestRelease('v1.2.0', []).newest, true);
  assert.equal(newestRelease('v1.2.0', ['v1.3.0']).newest, false);
});

test('a TAG that is not a release tag fails', () => {
  assert.throws(() => newestRelease('', ['v1.0.0']), /not a vX\.Y\.Z release tag/);
  assert.throws(() => newestRelease('main', ['v1.0.0']), /not a vX\.Y\.Z release tag/);
});

test('listTags follows pagination and keeps only tag refs', async () => {
  const pages = {
    'https://api.test/repos/o/r/git/matching-refs/tags/v?per_page=100': {
      body: [{ ref: 'refs/tags/v1.0.0' }, { ref: 'refs/tags/v1.1.0' }],
      link: '<https://api.test/next>; rel="next", <https://api.test/last>; rel="last"',
    },
    'https://api.test/next': { body: [{ ref: 'refs/tags/v1.2.0' }, { ref: 'refs/heads/v9.9.9' }, {}], link: '' },
  };
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push([url, opts.headers.Authorization]);
    const page = pages[url];
    return { ok: true, status: 200, json: async () => page.body, headers: { get: () => page.link } };
  };
  const tags = await listTags({ api: 'https://api.test', repo: 'o/r', token: 't', prefix: 'v', fetchImpl });
  assert.deepEqual(tags, ['v1.0.0', 'v1.1.0', 'v1.2.0']);
  assert.deepEqual(seen.map(([, auth]) => auth), ['Bearer t', 'Bearer t']);
});

test('listTags fails on an API error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, json: async () => [], headers: { get: () => '' } });
  await assert.rejects(listTags({ api: 'https://api.test', repo: 'o/r', token: 't', prefix: 'v', fetchImpl }), /returned 404/);
});

// .github#261: TAG_PREFIX gets lib-release's check before any tag is read, so
// a prefix with a newline never lets a TAG reach GITHUB_OUTPUT.
test('a TAG_PREFIX that lib-release refuses fails before any API call or output', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'storybook-latest-')), 'output');
  writeFileSync(out, '');
  const cli = spawnSync(process.execPath, [new URL('./lib-publish-storybook-latest.mjs', import.meta.url).pathname], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      TAG: 'v\nlatest=evil\nv1.0.0',
      TAG_PREFIX: 'v\nlatest=evil\nv',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'http://127.0.0.1:9',
      GH_TOKEN: 't',
      GITHUB_OUTPUT: out,
    },
  });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /^::error::Invalid tag_prefix 'v%0Alatest=evil%0Av'/m);
  assert.equal(readFileSync(out, 'utf8'), '');
  for (const prefix of ['V', 'x-', '-v', 'Lib-v']) {
    const r = spawnSync(process.execPath, [new URL('./lib-publish-storybook-latest.mjs', import.meta.url).pathname], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TAG: `${prefix}1.0.0`, TAG_PREFIX: prefix, GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_OUTPUT: out },
    });
    assert.match(r.stderr, /Invalid tag_prefix/, prefix);
  }
});
