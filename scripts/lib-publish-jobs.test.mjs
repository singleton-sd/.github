// #58: in lib-publish.yml only the record job holds contents: write, and it
// checks out this repository's helper only (no caller code).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const text = readFileSync(path.join(here, '..', '.github', 'workflows', 'lib-publish.yml'), 'utf8');

/** Split the top-level jobs: map into { name: body }. */
function jobs(src) {
  const body = src.slice(src.indexOf('\njobs:\n') + 7);
  const out = {};
  let name = null;
  for (const line of body.split('\n')) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      name = m[1];
      out[name] = '';
    } else if (/^\S/.test(line)) {
      break;
    } else if (name) {
      out[name] += `${line}\n`;
    }
  }
  return out;
}

const all = jobs(text);

test('lib-publish has plan, tag, record and publish jobs', () => {
  assert.deepEqual(Object.keys(all), ['plan', 'tag', 'record', 'publish']);
});

test('only the record job has contents: write', () => {
  for (const [name, body] of Object.entries(all)) {
    const perms = /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(`\n${body}`)?.[1] ?? '';
    assert.equal(/contents:\s*write/.test(perms), name === 'record', `${name}: ${perms}`);
  }
});

test('the record job checks out only the workflow repository and runs no caller code', () => {
  const body = all.record;
  const checkouts = body.split('uses: actions/checkout@').slice(1);
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0], /repository: \$\{\{ job\.workflow_repository \}\}/);
  assert.match(checkouts[0], /ref: \$\{\{ job\.workflow_sha \}\}/);
  assert.doesNotMatch(body, /pnpm|npm (ci|install)|working-directory:/);
  assert.match(body, /GH_TOKEN: \$\{\{ github\.token \}\}/);
});

test('the tag job no longer writes the record; publish waits for record', () => {
  assert.doesNotMatch(all.tag, /lib-release\.mjs" record/);
  assert.match(all.publish, /needs: \[plan, tag, record\]/);
  assert.match(all.publish, /needs\.record\.result == 'success' \|\| needs\.record\.result == 'skipped'/);
});
