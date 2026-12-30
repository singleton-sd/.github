// #58: in lib-publish.yml only the record job holds contents: write, and it
// checks out this repository's helper only (no caller code).
// #125: the optional Storybook jobs run only after publish. #173: the deploy
// is a call to pages-deploy-app.yml, live never on a pull request or a ref
// other than the default branch.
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

test('the Storybook deploy is live only on push or workflow_dispatch from the default branch; a dry run calls it with dry_run', () => {
  const c = cond(all['storybook-deploy']);
  assert.match(c, /needs\.storybook-build\.result == 'success' && \(inputs\.dry_run \|\|/);
  // pages-deploy-app-plan.mjs deploys production only for these two events.
  assert.match(c, /\(\(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\) &&/);
  assert.doesNotMatch(c, /!=/);
  // storybook-build refuses any other live event, so nothing skips silently.
  assert.match(all['storybook-build'], /"\$\{GITHUB_EVENT_NAME\}" != "push" \] && \[ "\$\{GITHUB_EVENT_NAME\}" != "workflow_dispatch" \]/);
  // Dry runs queue apart from live deploys.
  assert.match(all['storybook-deploy'], /group: lib-publish-storybook-\$\{\{ github\.repository \}\}-\$\{\{ inputs\.storybook_pages_project \}\}-\$\{\{ inputs\.dry_run && format\('dry-run-\{0\}', github\.run_id\) \|\| 'live' \}\}\n/);
  assert.match(c, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(all['storybook-deploy'], /\n {6}dry_run: \$\{\{ inputs\.dry_run \}\}\n/);
});

test('#173: the Storybook deploys through pages-deploy-app.yml; no lib-publish job runs wrangler or reads the token', () => {
  const body = all['storybook-deploy'];
  assert.match(body, /\n {4}uses: \.\/\.github\/workflows\/pages-deploy-app\.yml(?: # zizmor: ignore\[self-repository\])?\n/);
  assert.equal(perms(body), '      contents: read\n      id-token: write\n');
  assert.doesNotMatch(body, /\n {4}(steps|secrets|runs-on):/);
  // The release identity never gets the token: the deploy app is the default.
  assert.match(body, /client_id: \$\{\{ inputs\.storybook_azure_client_id \|\| '12e5d608-a6c7-4a4a-8aaf-c068e14daa48' \}\}/);
  assert.match(text, /storybook_azure_client_id:\n(?: {8}.*\n)*? {8}default: 12e5d608-a6c7-4a4a-8aaf-c068e14daa48\n/);
  assert.doesNotMatch(text, /vars\.AZURE_RELEASE_CLIENT_ID/);
  for (const [name, job] of Object.entries(all)) {
    const code = job.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    assert.doesNotMatch(code, /wrangler|CLOUDFLARE_API_TOKEN|azure-kv-read/, name);
  }
  // The secret's name only goes to pages-deploy-app as an input.
  assert.equal(text.split('cloudflare-pages-api-token').length - 1, 1);
});

test('#173: only the newest release deploys; pages-deploy-app checks it before wrangler or any token', () => {
  assert.match(all['storybook-deploy'], /newest_release_tag: \$\{\{ needs\.plan\.outputs\.tag \}\}/);
  assert.match(all['storybook-deploy'], /tag_prefix: \$\{\{ inputs\.tag_prefix \}\}/);
  assert.match(all['storybook-deploy'], /commit_hash: \$\{\{ needs\.storybook-build\.outputs\.sha \}\}/);
  const app = readFileSync(path.join(here, '..', '.github', 'workflows', 'pages-deploy-app.yml'), 'utf8');
  const deploy = app.slice(app.indexOf('\n  deploy:\n'));
  const check = deploy.indexOf('lib-publish-storybook-latest.mjs');
  assert.ok(check > 0, 'newest-release check missing');
  for (const later of ['npm ci --ignore-scripts', 'actions/azure-oidc-login', 'pages deploy']) {
    assert.ok(deploy.indexOf(later) > check, `${later} must come after the newest-release check`);
  }
  // Wrangler, download, output check, login, logout and deploy are gated on it.
  assert.equal(deploy.split("steps.newest.outputs.newest != 'false'").length - 1, 6);
  // A dry run deploys nothing: a tag API error must not fail it.
  assert.match(deploy, /id: newest\n {8}if: \$\{\{ inputs\.newest_release_tag != '' && !inputs\.dry_run \}\}\n/);
  // Dry runs queue apart from live deploys in the nested job too.
  assert.match(deploy, /group: pages-deploy-app-\$\{\{ github\.repository \}\}-\$\{\{ matrix\.project \}\}-\$\{\{ needs\.plan\.outputs\.branch \}\}-\$\{\{ inputs\.dry_run && format\('dry-run-\{0\}', github\.run_id\) \|\| 'live' \}\}\n/);
});

test('#173: storybook-build refuses a default branch pages-deploy-app would reject, loudly, before the deploy', () => {
  assert.match(all['storybook-build'], /\[\[ ! "\$\{DEFAULT_BRANCH\}" =~ \^\[A-Za-z0-9\._-\]\{1,100\}\$ \]\]/);
  const plan = readFileSync(path.join(here, 'pages-deploy-app-plan.mjs'), 'utf8');
  assert.match(plan, /const BRANCH_RE = \/\^\[A-Za-z0-9\._-\]\{1,100\}\$\/;/);
});

test('a dry run builds its own commit (resume_tag: the tag); a release the release commit', () => {
  assert.match(all['storybook-build'], /ref: \$\{\{ inputs\.dry_run && inputs\.resume_tag == '' && github\.sha \|\| needs\.tag\.outputs\.release_sha \|\| needs\.plan\.outputs\.source_sha \}\}/);
});

test('a release off the default branch fails storybook-build instead of skipping the deploy', () => {
  assert.match(all['storybook-build'], /"\$\{GITHUB_REF\}" != "refs\/heads\/\$\{DEFAULT_BRANCH\}"/);
});

// .github#318 (decision A): pnpm 10.34 and later ignore `${VAR}` auth lines
// in a project .npmrc. Every lib-publish step that holds the registry token
// and runs pnpm or npm reads it from a RUNNER_TEMP user config set earlier
// in its job, and no step writes an auth line anywhere else.
const { loadYaml } = await import('./lint-contract.mjs');

// The one config step lib-publish uses, exactly as written (any change is
// re-reviewed here), and setup-node's registry-url form for npm publish.
const CONFIG_RUN = [
  'set -euo pipefail',
  'npmrc="${RUNNER_TEMP}/lib-publish-read.npmrc"',
  'umask 077',
  "printf '%s\\n' '@singleton-sd:registry=https://npm.pkg.github.com' \\",
  '  "//npm.pkg.github.com/:_authToken=\\${NODE_AUTH_TOKEN}" > "${npmrc}"',
  'echo "NPM_CONFIG_USERCONFIG=${npmrc}" >> "${GITHUB_ENV}"',
].join('\n');

/** Is this exactly a user-config step that always runs? */
function setsUserConfig(step) {
  if (step.if !== undefined) return false;
  if (String(step.uses || '').startsWith('actions/setup-node@')) {
    // setup-node writes registry-url's .npmrc under RUNNER_TEMP and exports it.
    return step.with?.['registry-url'] === 'https://npm.pkg.github.com' && step.with?.scope === '@singleton-sd';
  }
  return String(step.run || '').trim() === CONFIG_RUN;
}

const hasToken = (env) => Boolean(env && 'NODE_AUTH_TOKEN' in env);
// A token in the workflow or job env reaches every step of the job.
// Case-insensitive, like GitHub expressions (secrets.NODE_AUTH_TOKEN).
const TOKEN_EXPR = /secrets\.node_auth_token|github\.token/i;
const holdsToken = (step, job = {}, wf = {}) =>
  hasToken(step.env) ||
  hasToken(job.env) ||
  hasToken(wf.env) ||
  Object.values(step.with || {}).some((v) => TOKEN_EXPR.test(String(v))) ||
  // A token under another env name (github.token alone is GH_TOKEN's).
  Object.values(step.env || {}).some((v) => /secrets\.node_auth_token/i.test(String(v)));

/** Steps that hold NODE_AUTH_TOKEN (any could reach the registry, e.g. lib-release's npm view): each must follow a user config. */
function tokenStepsWithoutUserConfig(workflow) {
  const missing = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    let configured = false;
    for (const step of job.steps || []) {
      if (setsUserConfig(step)) configured = true;
      if (holdsToken(step, job, workflow) && !configured) missing.push(`${id}: ${step.name}`);
    }
  }
  return missing;
}

const workflow = loadYaml(text);

test('#318: every lib-publish token step reads its auth from a RUNNER_TEMP user config', () => {
  for (const id of ['plan', 'storybook-build']) {
    const step = workflow.jobs[id].steps.find((s) => s.name === 'Configure GitHub Packages read access');
    assert.ok(step, `${id}: no "Configure GitHub Packages read access" step`);
    assert.equal(
      String(step.run).trim(),
      CONFIG_RUN,
      `${id}: the config step's text changed: re-review it and update CONFIG_RUN in this test`,
    );
    assert.equal(step.if, undefined, `${id}: the config step must always run (no if:)`);
  }
  assert.deepEqual(tokenStepsWithoutUserConfig(workflow), []);
  // The check covers exactly these steps; a new token step must be added here.
  const holders = Object.entries(workflow.jobs).flatMap(([id, job]) =>
    (job.steps || []).filter((s) => holdsToken(s, job, workflow)).map((s) => `${id}: ${s.name}`),
  );
  assert.deepEqual(holders, [
    'plan: Plan release',
    'plan: Install dependencies',
    'plan: Test',
    'publish: Publish to GitHub Packages',
    'storybook-build: Install dependencies',
  ]);
  // semantic-release's npm ci runs before the config, with no token.
  const analyzer = workflow.jobs.plan.steps.find((s) => s.name === 'Install semantic-release analyzer (pinned, no scripts)');
  assert.ok(analyzer, 'plan: the semantic-release analyzer step was renamed: update this test');
  assert.ok(!holdsToken(analyzer, workflow.jobs.plan, workflow), 'plan: the analyzer must run without the token');
});

test('#318: no lib-publish step writes a registry auth line outside RUNNER_TEMP', () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps || []) {
      const run = String(step.run || '');
      // Case-sensitive, so NODE_AUTH_TOKEN alone doesn't match.
      if (/_auth|\.npmrc/.test(run)) {
        assert.ok(setsUserConfig(step), `${id}: ${step.name} touches an npmrc or auth setting outside the RUNNER_TEMP user config`);
      }
      for (const key of Object.keys(step.env || {})) {
        assert.ok(!/^npm_config_.*_auth/i.test(key), `${id}: ${step.name}: env ${key} sets a registry auth setting`);
      }
    }
  }
});

/** Other routes that would move the token or the user config: none is allowed outside a config step. */
function otherRoutes(workflow) {
  const found = [];
  const userconfigKey = (env) => Object.keys(env || {}).some((k) => k.toLowerCase() === 'npm_config_userconfig');
  if (userconfigKey(workflow.env)) found.push('workflow env: NPM_CONFIG_USERCONFIG');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (userconfigKey(job.env)) found.push(`${id}: job env NPM_CONFIG_USERCONFIG`);
    for (const step of job.steps || []) {
      if (userconfigKey(step.env)) found.push(`${id}: ${step.name}: env NPM_CONFIG_USERCONFIG`);
      const run = String(step.run || '');
      const moves = /npm_config_userconfig\s*(?:=|<<)|--(?:config\.)?userconfig\b|(?:unset|-u)\s+npm_config_userconfig/i;
      if (moves.test(run) && !setsUserConfig(step)) found.push(`${id}: ${step.name}: sets the user config`);
      if (String(step.uses || '').startsWith('actions/setup-node@') && step.with?.['registry-url'] && !setsUserConfig(step)) {
        found.push(`${id}: ${step.name}: setup-node registry-url replaces the user config`);
      }
      if (/NODE_AUTH_TOKEN\s*(?:=|<<)/.test(run) && /GITHUB_ENV/.test(run)) found.push(`${id}: ${step.name}: exports NODE_AUTH_TOKEN`);
    }
  }
  return found;
}

test('#318: nothing else moves the user config or exports the token', () => {
  assert.deepEqual(otherRoutes(workflow), []);
  const install = { name: 'Install', env: { NODE_AUTH_TOKEN: 't', npm_config_userconfig: '.npmrc' }, run: 'pnpm install' };
  const exporter = { name: 'Export', run: 'echo "NODE_AUTH_TOKEN=x" >> "${GITHUB_ENV}"' };
  const heredoc = { name: 'Heredoc', run: `printf 'NODE_AUTH_TOKEN<<E\\n%s\\nE\\n' "$T" >> "$GITHUB_ENV"` };
  assert.deepEqual(otherRoutes({ jobs: { j: { steps: [heredoc] } } }), ['j: Heredoc: exports NODE_AUTH_TOKEN']);
  const later = { name: 'Later', run: 'echo "NPM_CONFIG_USERCONFIG=.npmrc" >> "${GITHUB_ENV}"' };
  const flag = { name: 'Flag', run: 'pnpm install --userconfig .npmrc' };
  const unset = { name: 'Unset', run: 'env -u NPM_CONFIG_USERCONFIG pnpm install' };
  const npmjs = { name: 'Npmjs', uses: 'actions/setup-node@x', with: { 'registry-url': 'https://registry.npmjs.org' } };
  assert.deepEqual(otherRoutes({ jobs: { j: { steps: [flag, unset, npmjs] } } }), [
    'j: Flag: sets the user config',
    'j: Unset: sets the user config',
    'j: Npmjs: setup-node registry-url replaces the user config',
  ]);
  assert.deepEqual(otherRoutes({ env: { NPM_CONFIG_USERCONFIG: 'x' }, jobs: { j: { steps: [install, exporter, later] } } }), [
    'workflow env: NPM_CONFIG_USERCONFIG',
    'j: Install: env NPM_CONFIG_USERCONFIG',
    'j: Export: exports NODE_AUTH_TOKEN',
    'j: Later: sets the user config',
  ]);
});

test('#318: the user-config check catches a token step before the config, and a project .npmrc', () => {
  const userConfig = workflow.jobs.plan.steps.find(setsUserConfig);
  const install = { name: 'Install', env: { NODE_AUTH_TOKEN: 't' }, run: 'pnpm install --frozen-lockfile' };
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { steps: [userConfig, install] } } }), []);
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { steps: [install, userConfig] } } }), ['j: Install']);
  // A job- or workflow-level token covers the steps before the config too.
  const bare = { name: 'Analyze', run: 'npm ci' };
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { env: { NODE_AUTH_TOKEN: 't' }, steps: [bare, userConfig] } } }), [
    'j: Analyze',
  ]);
  assert.deepEqual(
    tokenStepsWithoutUserConfig({ env: { NODE_AUTH_TOKEN: 't' }, jobs: { j: { steps: [bare, userConfig] } } }),
    ['j: Analyze'],
  );
  const project = { ...userConfig, run: userConfig.run.replace('${RUNNER_TEMP}/', '') };
  assert.ok(!setsUserConfig(project));
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { steps: [project, install] } } }), ['j: Install']);
  const redirected = { ...userConfig, run: userConfig.run.replace('> "${npmrc}"', '> .npmrc') };
  assert.ok(!setsUserConfig(redirected));
  const extra = { ...userConfig, run: `${userConfig.run}\necho '//npm.pkg.github.com/:_authToken=x' >> .npmrc\n` };
  assert.ok(!setsUserConfig(extra));
  assert.ok(!setsUserConfig({ ...userConfig, if: "${{ inputs.x != '' }}" }));
  const split = { ...userConfig, run: userConfig.run.replace("printf '%s\\n' '@singleton-sd:registry=https://npm.pkg.github.com' \\\n  ", 'echo ') };
  assert.ok(!setsUserConfig(split));
  const action = { name: 'Install action', uses: './x', with: { token: '${{ secrets.node_auth_token || github.token }}' } };
  const upper = { name: 'Upper', run: 'pnpm install', env: { PKG: '${{ secrets.NODE_AUTH_TOKEN }}' } };
  const upperWith = { name: 'Upper with', uses: './x', with: { token: '${{ Secrets.Node_Auth_Token }}' } };
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { steps: [upper, upperWith, userConfig] } } }), [
    'j: Upper',
    'j: Upper with',
  ]);
  assert.deepEqual(tokenStepsWithoutUserConfig({ jobs: { j: { steps: [action, userConfig] } } }), ['j: Install action']);
  const setupNode = workflow.jobs.publish.steps.find((s) => String(s.uses || '').startsWith('actions/setup-node@'));
  assert.ok(setsUserConfig(setupNode));
  assert.ok(!setsUserConfig({ ...setupNode, with: { ...setupNode.with, 'registry-url': undefined } }));
});
