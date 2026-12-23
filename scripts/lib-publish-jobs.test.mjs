// #58: in lib-publish.yml only the record job holds contents: write, and it
// checks out this repository's helper only (no caller code).
// #125: the optional Storybook jobs run only after publish, and the deploy
// job (Cloudflare token) never on a dry run, a pull request or a ref other
// than the default branch.
// #170: in private repos tag and publish (release credentials) default to
// the dedicated singleton-release runner; every other job keeps singleton-home-1.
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

test('lib-publish has plan, tag, record, publish and the Storybook jobs', () => {
  assert.deepEqual(Object.keys(all), ['changes', 'plan', 'tag', 'record', 'publish', 'storybook-build', 'storybook-deploy']);
});

test('docs-only skip (.github#142): only on an opted-in dry_run pull request, and plan runs unless changes says docs_only', () => {
  assert.equal(
    cond(all.changes),
    "${{ inputs.docs_only_skip && inputs.dry_run && github.event_name == 'pull_request' }}",
  );
  assert.match(perms(all.changes), /^ {6}contents: read\n$/);
  assert.match(all.changes, /\n {4}continue-on-error: true\n/);
  assert.doesNotMatch(all.changes, /pnpm|npm (ci|install)|working-directory:|secrets\./);
  assert.match(all.changes, /scripts\/docs-only-changes\.sh/);
  assert.match(all.plan, /\n {4}needs: changes\n/);
  // !cancelled(): a skipped or failed changes job still runs plan.
  assert.equal(cond(all.plan), "${{ !cancelled() && needs.changes.outputs.docs_only != 'true' }}");
  // Every job after plan needs plan to have succeeded, so a skipped plan
  // skips them too: none can publish or deploy on a docs-only skip.
  for (const name of ['tag', 'record', 'publish', 'storybook-build', 'storybook-deploy']) {
    assert.match(all[name], /needs: (plan|\[plan,)/, name);
  }
});

test('docs-only skip (.github#142): the skipped changes job never skips a release job', () => {
  // changes is skipped on every release run. A job whose if: has no status
  // function gets the implicit success(), which is false when any job up
  // the needs chain was skipped, so every job after plan must start with
  // !cancelled() or always() and check the results it depends on.
  for (const name of ['plan', 'tag', 'record', 'publish', 'storybook-build', 'storybook-deploy']) {
    assert.match(cond(all[name]), /^\$\{\{ (!cancelled\(\)|always\(\)) && /, name);
  }
  assert.match(cond(all.tag), /needs\.plan\.result == 'success'/);
  assert.match(cond(all.record), /needs\.plan\.result == 'success' && needs\.tag\.result == 'success'/);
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

/** The job's if: expression, folded onto one line. */
function cond(body) {
  const m = /\n {4}if: >-\n((?: {6}.*\n)+)/.exec(`\n${body}`);
  return m ? m[1].replace(/\s+/g, ' ').trim() : (/\n {4}if: (.*)\n/.exec(`\n${body}`)?.[1] ?? '');
}

function perms(body) {
  return /\n {4}permissions:\n((?: {6}.*\n)+)/.exec(`\n${body}`)?.[1] ?? '';
}

test('without storybook_pages_project the Storybook jobs never run', () => {
  assert.match(text, /storybook_pages_project:\n(?: {8}.*\n)*? {8}default: ""\n/);
  assert.match(cond(all['storybook-build']), /inputs\.storybook_pages_project != ''/);
  // The deploy job needs a successful build, so it is off too.
  assert.match(cond(all['storybook-deploy']), /needs\.storybook-build\.result == 'success'/);
  // The four release jobs do not mention the Storybook at all.
  for (const name of ['plan', 'tag', 'record', 'publish']) {
    const code = all[name].split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    assert.doesNotMatch(code, /storybook/i, name);
  }
});

test('the Storybook build runs after publish succeeded (or on a dry run), with read tokens only', () => {
  const body = all['storybook-build'];
  assert.match(body, /needs: \[plan, tag, record, publish\]/);
  // Every dry run builds (a pull request that releases nothing too); a real
  // run only builds a release, after publish.
  assert.match(cond(body), /needs\.plan\.result == 'success' && \(\(inputs\.dry_run && \(github\.event\.pull_request == null \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository\)\) \|\| \(needs\.plan\.outputs\.kind == 'release' && \(needs\.publish\.result == 'success' \|\|/);
  // Skipped publish counts only when every package is already on the registry.
  assert.match(cond(body), /github\.event_name == 'workflow_dispatch' && needs\.publish\.result == 'skipped' && needs\.plan\.outputs\.publish_count == '0' && needs\.tag\.result != 'failure' && needs\.record\.result != 'failure'/);
  // The chore(release) push (a push event, publish_count 0) never rebuilds.
  assert.equal(cond(body).split('publish_count').length - 1, 1);
  assert.match(cond(body), /^\$\{\{ !cancelled\(\)/);
  assert.doesNotMatch(perms(body), /write/);
});

test('the Storybook deploy refuses dry runs, pull requests and refs other than the default branch', () => {
  const c = cond(all['storybook-deploy']);
  assert.match(c, /!inputs\.dry_run/);
  assert.match(c, /github\.event_name != 'pull_request'/);
  assert.match(c, /github\.event_name != 'pull_request_target'/);
  assert.match(c, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
});

test('the Storybook deploy checks the ref before installing wrangler or reading any token', () => {
  const body = all['storybook-deploy'];
  const guard = body.indexOf('lib-publish-storybook-guard.sh');
  assert.ok(guard > 0, 'guard step missing');
  assert.match(body, /CHECK_REF: "true"/);
  for (const later of ['npm ci --ignore-scripts', 'azure/login@', 'azure-kv-read.sh', 'pages deploy']) {
    const at = body.indexOf(later);
    assert.ok(at > guard, `${later} must come after the guard`);
  }
  // Wrangler is installed from the lockfile before the Azure login.
  assert.ok(body.indexOf('npm ci --ignore-scripts') < body.indexOf('azure/login@'));
});

test('the Storybook deploy holds id-token, checks out only this repository and runs no caller code', () => {
  const body = all['storybook-deploy'];
  assert.match(perms(body), /id-token: write/);
  assert.doesNotMatch(perms(body), /contents: write|packages: write/);
  const checkouts = body.split('uses: actions/checkout@').slice(1);
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0], /repository: \$\{\{ job\.workflow_repository \}\}/);
  assert.match(checkouts[0], /ref: \$\{\{ job\.workflow_sha \}\}/);
  assert.ok(body.indexOf('rm -rf "${GITHUB_WORKSPACE}/.github-workflows-src"') < body.indexOf('uses: actions/checkout@'));
  assert.doesNotMatch(body, /pnpm|working-directory:/);
  // The token reaches only the deploy step, as a step output, never GITHUB_ENV.
  assert.match(body, /AZURE_KV_WRITE_TO: output/);
  assert.equal(body.split('steps.kv.outputs.CLOUDFLARE_API_TOKEN').length - 1, 1);
  assert.match(body, /allow-no-subscriptions: true/);
  assert.match(body, /vars\.AZURE_RELEASE_CLIENT_ID/);
});

test('the Storybook deploy goes ahead only for the newest release', () => {
  const body = all['storybook-deploy'];
  const check = body.indexOf('lib-publish-storybook-latest.mjs');
  assert.ok(check > body.indexOf('lib-publish-storybook-guard.sh'));
  for (const later of ['npm ci --ignore-scripts', 'azure/login@', 'azure-kv-read.sh', 'pages deploy']) {
    assert.ok(body.indexOf(later) > check, `${later} must come after the newest-release check`);
  }
  // Every step from wrangler to the deploy is gated on it.
  const gated = body.split("if: ${{ steps.newest.outputs.newest == 'true' }}").length - 1;
  assert.equal(gated, 7);
});

test('a dry run builds its own commit (resume_tag: the tag); a release the release commit', () => {
  assert.match(all['storybook-build'], /ref: \$\{\{ inputs\.dry_run && inputs\.resume_tag == '' && github\.sha \|\| needs\.tag\.outputs\.release_sha \|\| needs\.plan\.outputs\.source_sha \}\}/);
});

test('a release off the default branch fails storybook-build instead of skipping the deploy', () => {
  assert.match(all['storybook-build'], /"\$\{GITHUB_REF\}" != "refs\/heads\/\$\{DEFAULT_BRANCH\}"/);
});

/**
 * Evaluate a job's runs-on expression for one caller context. Only the
 * operators these lines use are translated (fromJSON, format('{0}', x),
 * ==, !=, &&, ||, string literals, inputs.* and github.event.repository).
 */
function runsOn(body, { inputs = {}, repository } = {}) {
  const line = /\n {4}runs-on: \$\{\{ (.*) \}\}\n/.exec(`\n${body}`)?.[1];
  assert.ok(line, 'runs-on expression');
  const js = line
    .replaceAll('fromJSON(', 'JSON.parse(')
    .replaceAll("format('{0}', github.event.repository.private)", 'String(repo?.private)')
    .replace(/(?<![=!])==(?!=)/g, '===')
    .replace(/!=(?!=)/g, '!==');
  assert.doesNotMatch(js, /github\.|format\(/, `untranslated expression: ${js}`);
  const all = { runs_on: '', docker_runs_on: '', redis: false, docker: false, ...inputs };
  return new Function('inputs', 'repo', `return ${js};`)(all, repository);
}

const HOME = ['self-hosted', 'linux', 'amd64', 'singleton-home-1'];
const CI = ['self-hosted', 'linux', 'arm64', 'singleton-ci'];
const RELEASE = ['self-hosted', 'linux', 'arm64', 'singleton-release'];
const HOSTED = ['ubuntu-latest'];

test('#170: tag and publish default to singleton-release in private repos', () => {
  for (const name of ['tag', 'publish']) {
    assert.deepEqual(runsOn(all[name], { repository: { private: true } }), RELEASE, name);
    assert.deepEqual(runsOn(all[name], { repository: { private: false } }), HOSTED, name);
    // A schedule event has no repository: hosted, as before.
    assert.deepEqual(runsOn(all[name], {}), HOSTED, name);
    // An explicit runs_on still wins, in private and public repos.
    for (const priv of [true, false]) {
      assert.deepEqual(runsOn(all[name], { inputs: { runs_on: JSON.stringify(HOME) }, repository: { private: priv } }), HOME, name);
    }
    // docker_runs_on is for Docker jobs only.
    assert.deepEqual(runsOn(all[name], { inputs: { docker_runs_on: JSON.stringify(HOME), docker: true }, repository: { private: true } }), RELEASE, name);
  }
});

test('#170: the other lib-publish jobs still default to singleton-home-1 in private repos', () => {
  for (const name of ['changes', 'plan', 'record', 'storybook-build', 'storybook-deploy']) {
    assert.deepEqual(runsOn(all[name], { repository: { private: true } }), HOME, name);
    assert.deepEqual(runsOn(all[name], { repository: { private: false } }), HOSTED, name);
  }
  // plan with redis or docker follows docker_runs_on (default: home-1 too).
  assert.deepEqual(runsOn(all.plan, { inputs: { redis: true }, repository: { private: true } }), HOME);
  assert.deepEqual(runsOn(all.plan, { inputs: { docker: true, docker_runs_on: JSON.stringify(CI) }, repository: { private: true } }), CI);
});

test('#170: tag and publish say they stay on singleton-release and when it may be retired', () => {
  for (const name of ['tag', 'publish']) {
    // Comments wrap, so join the comment lines first.
    const comments = all[name].split('\n').filter((l) => /^\s*#/.test(l)).map((l) => l.replace(/^\s*#\s?/, '')).join(' ');
    assert.match(comments, /credential jobs must not\s+share a runner with PR code/, name);
    assert.match(comments, /singleton-sd\/engineering#467/, name);
    assert.match(comments, /singleton-sd\/engineering#506/, name);
  }
});

/** Split a job body into its steps: [{ name, body }]. */
function steps(body) {
  return body.split(/\n {6}- /).slice(1).map((s) => ({ name: /^name: (.*)/.exec(s)?.[1] ?? '', body: s }));
}

test('#170: tag keeps the App token and the az session out of files other runner users can read', () => {
  const tag = steps(all.tag);
  const idx = (name) => tag.findIndex((s) => s.name === name);
  const lock = idx('Keep credential files private to this runner user');
  assert.ok(lock >= 0 && lock < idx('Mint the singleton-release App token'), 'RUNNER_TEMP is locked before the key is read');
  assert.match(tag[lock].body, /chmod 0700 "\$\{RUNNER_TEMP\}" "\$\{GITHUB_WORKSPACE\}"/);
  assert.match(tag[lock].body, /mktemp -d "\$\{RUNNER_TEMP\}\/azure-config\.XXXXXX"/);
  assert.match(tag[lock].body, /AZURE_CONFIG_DIR=\$\{azdir\}" >> "\$\{GITHUB_ENV\}"/);
  // No step writes the auth header to .git/config; the push step passes it by env.
  assert.doesNotMatch(all.tag, /git config --local http\.https:\/\/github\.com\/\.extraheader/);
  const push = tag[idx('Commit, tag and push')].body;
  assert.match(push, /export GIT_CONFIG_KEY_2=http\.https:\/\/github\.com\/\.extraheader/);
  assert.match(push, /unset APP_TOKEN/);
  const forget = tag[idx('Forget App git and Azure credentials')].body;
  assert.match(forget, /if: \$\{\{ always\(\) \}\}/);
  assert.match(tag[lock].body, /id: lock/);
  assert.match(tag[lock].body, /echo "az_dir=\$\{azdir\}" >> "\$\{GITHUB_OUTPUT\}"/);
  assert.match(forget, /AZ_DIR: \$\{\{ steps\.lock\.outputs\.az_dir \}\}/);
  // Never the default ~/.azure session or a host-wide AZURE_CONFIG_DIR.
  assert.doesNotMatch(forget, /\$\{AZURE_CONFIG_DIR/);
  assert.doesNotMatch(forget, /^\s+az (logout|account clear)/m);
  assert.match(forget, /AZURE_CONFIG_DIR="\$\{AZ_DIR\}" az logout/);
  assert.match(forget, /rm -rf "\$\{AZ_DIR\}"/);
});

test('#170: the tag cleanup removes only the job-only az folder under RUNNER_TEMP', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, existsSync, writeFileSync, chmodSync } = await import('node:fs');
  const os = await import('node:os');
  const step = steps(all.tag).find((s) => s.name === 'Forget App git and Azure credentials').body;
  const script = step.slice(step.indexOf('run: |\n') + 7).replace(/^ {10}/gm, '');
  const root = mkdtempSync(path.join(os.tmpdir(), 'lp170-'));
  const temp = path.join(root, 'temp');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  // A fake az records every call, and the env it saw.
  writeFileSync(path.join(bin, 'az'), `#!/bin/sh\necho "$AZURE_CONFIG_DIR $*" >> "${root}/az.log"\n`);
  chmodSync(path.join(bin, 'az'), 0o755);
  const run = (azDir, extra = {}) => execFileSync('bash', ['-c', script], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, AZ_DIR: azDir, ...extra },
    encoding: 'utf8',
  });
  const hostDir = path.join(root, 'host-azure');
  mkdirSync(hostDir);
  // The lock step never ran: nothing is removed and az is not called.
  run('', { AZURE_CONFIG_DIR: hostDir });
  // A folder outside RUNNER_TEMP is refused too.
  run(hostDir, { AZURE_CONFIG_DIR: hostDir });
  // A path that climbs out of the job-only folder, or a symlink, is refused.
  mkdirSync(path.join(temp, 'azure-config.a'), { recursive: true });
  run(path.join(temp, 'azure-config.a', '..', '..', 'host-azure'));
  const { symlinkSync } = await import('node:fs');
  symlinkSync(hostDir, path.join(temp, 'azure-config.link'));
  run(path.join(temp, 'azure-config.link'));
  assert.ok(existsSync(hostDir));
  assert.ok(!existsSync(path.join(root, 'az.log')));
  // The job-only folder is logged out of and removed.
  const jobDir = path.join(temp, 'azure-config.abc123');
  mkdirSync(jobDir, { recursive: true });
  run(jobDir, { AZURE_CONFIG_DIR: hostDir });
  assert.ok(!existsSync(jobDir));
  assert.ok(existsSync(hostDir));
  const log = readFileSync(path.join(root, 'az.log'), 'utf8').trim().split('\n');
  assert.deepEqual(log, [`${jobDir} logout`, `${jobDir} account clear`]);
});

test('#170: every tag checkout leaves no credentials behind', () => {
  for (const s of steps(all.tag)) {
    if (/checkout@/.test(s.body)) assert.match(s.body, /persist-credentials: false/, s.name);
  }
});

test('#170: publish locks RUNNER_TEMP first and gives the token to the publish step only', () => {
  const pub = steps(all.publish);
  assert.equal(pub[0].name, 'Keep job files private to this runner user');
  assert.match(pub[0].body, /chmod 0700 "\$\{RUNNER_TEMP\}" "\$\{GITHUB_WORKSPACE\}"/);
  const withToken = pub.filter((s) => /NODE_AUTH_TOKEN:/.test(s.body)).map((s) => s.name);
  assert.deepEqual(withToken, ['Publish to GitHub Packages']);
});
