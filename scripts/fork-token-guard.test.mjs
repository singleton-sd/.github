// #61: wherever caller code runs with a read token (app-verify install, test
// and image smoke, lib-publish plan, install and test (engineering#150) and
// storybook-build install (#125), app-image build, app-image-test, pages-build-app fetch), a fork's pull request gets none,
// whatever the caller passes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
const GUARD =
  '(github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository) && ';

function tokenLines(file) {
  return readFileSync(path.join(root, file), 'utf8')
    .split('\n')
    .filter((l) => /^\s+NODE_AUTH_TOKEN:/.test(l));
}

for (const [file, guarded, unguarded] of [
  ['app-verify.yml', 9, 0],
  ['lib-publish.yml', 4, 1],
  ['app-image.yml', 2, 0],
  ['app-image-test.yml', 1, 0],
  ['pages-build-app.yml', 1, 0],
  ['pages-visual-deps.yml', 1, 0],
]) {
  test(`${file}: every NODE_AUTH_TOKEN that reaches caller code is fork-guarded`, () => {
    const lines = tokenLines(file);
    const isGuarded = (l) => l.includes(`\${{ ${GUARD}`) && l.trimEnd().endsWith("|| '' }}");
    assert.equal(lines.filter(isGuarded).length, guarded, lines.join('\n'));
    const rest = lines.filter((l) => !isGuarded(l));
    assert.equal(rest.length, unguarded, rest.join('\n'));
    // The only unguarded one is lib-publish's publish job: no caller code,
    // main only, its own github.token.
    for (const l of rest) assert.equal(l.trim(), 'NODE_AUTH_TOKEN: ${{ github.token }}');
  });
}

// engineering#150 (Pato, PR #62): the test step gets a token only when the
// caller opts in with test_node_auth_token.
for (const [file, count] of [
  ['app-verify.yml', 4],
  ['lib-publish.yml', 1],
]) {
  test(`${file}: the test step's NODE_AUTH_TOKEN is opt-in`, () => {
    const gated = tokenLines(file).filter((l) => l.includes(`\${{ ${GUARD}inputs.test_node_auth_token && `));
    assert.equal(gated.length, count, gated.join('\n'));
  });
}
