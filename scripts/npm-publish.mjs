/**
 * Publish one tarball to npmjs with Trusted Publishing (.github#440 step 2,
 * .github#451). An untrusted build job made the tarball, and this runs in the
 * job that holds id-token: write.
 *
 * Usage: node npm-publish.mjs   (no arguments: one is refused)
 * Env, all required:
 *   RUNNER_TEMP   set by the runner.
 *   TARBALL       absolute path of the .tgz, a plain file.
 *   NAME          the package name the tarball must hold.
 *   VERSION       the version it must hold, with no build metadata.
 *   DIST_TAG      the dist-tag, always passed to npm. The caller chooses it:
 *                 this does not look at what is published already.
 *   ACCESS        public or restricted.
 *   PROVENANCE    true or false. With false no flag is passed, and npm may
 *                 still add provenance by itself for a public package.
 *
 * Exits 0 only when npm published. First this reads the tarball, without
 * unpacking it, with the checks of lib-publish-verify.mjs. It refuses a
 * package.json that would change how npm publishes:
 *   - a publishConfig that sets anything but the values above;
 *   - a top-level "tag", which npm takes instead of --tag, while it still
 *     prints the tag of --tag;
 *   - a top-level "dist" or "deprecated", which npm copies into what it sends.
 *
 * npm then runs once, with a fixed list of arguments and no shell, and reads
 * no config file but the npmrc in its own install. RUNNER_TEMP must not be in
 * a git repository, so never unpack an artifact straight into it.
 *   - it starts in a new empty folder, which is also its --prefix. Without
 *     that, npm looks through the parent folders for a package.json and
 *     reads the .npmrc beside it;
 *   - its home folder is new and empty, and holds its user and global config;
 *   - it gets only the environment variables in PASSED, so no npm_config_*,
 *     NODE_OPTIONS or npm token.
 * Its output is printed with workflow commands stopped, since it quotes the
 * tarball's names, and without the job's id-token request token. Errors go
 * to stdout too: on stderr the runner could read one while commands are still
 * stopped, and drop it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { checkFileName, readManifest } from './lib-publish-verify.mjs';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData, withCommandsStopped } from './workflow-command.mjs';

const REGISTRY = 'https://registry.npmjs.org/';

/** What npm reads to find its programs, to get the OIDC token and to describe the run in the provenance. */
const PASSED = [
  'PATH',
  'CI',
  'GITHUB_ACTIONS',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'GITHUB_EVENT_NAME',
  'GITHUB_REF',
  'GITHUB_REPOSITORY',
  'GITHUB_REPOSITORY_ID',
  'GITHUB_REPOSITORY_OWNER_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_RUN_ID',
  'GITHUB_SERVER_URL',
  'GITHUB_SHA',
  'GITHUB_WORKFLOW_REF',
  'RUNNER_ENVIRONMENT',
];

const PART = '(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const FORMATS = {
  RUNNER_TEMP: ['an absolute path', (v) => path.isAbsolute(v)],
  TARBALL: ['an absolute path', (v) => path.isAbsolute(v)],
  NAME: ['an npm package name', (v) => v.length <= 214 && /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/.test(v)],
  VERSION: ['X.Y.Z or X.Y.Z-<prerelease>', (v) => v.length <= 256 && new RegExp(`^(0|[1-9][0-9]*)(\\.(0|[1-9][0-9]*)){2}(-${PART}(\\.${PART})*)?$`).test(v)],
  // npm refuses a tag that is a version range, such as v1 or x. This rule is
  // simpler and refuses a little more, such as v1-lts.
  DIST_TAG: ['a dist-tag: a lowercase letter, then lowercase letters, digits, ".", "_" and "-", and not like a version (v1, x.1)', (v) => /^[a-z][a-z0-9._-]{0,99}$/.test(v) && !/^v*([0-9]|x(\.|$))/.test(v)],
  ACCESS: ['public or restricted', (v) => v === 'public' || v === 'restricted'],
  PROVENANCE: ['true or false', (v) => v === 'true' || v === 'false'],
};

function readInputs(env) {
  for (const [name, [format, ok]] of Object.entries(FORMATS)) {
    const value = env[name] ?? '';
    if (!ok(value)) throw new Error(`${name} ${value ? `is ${JSON.stringify(value)}: it` : 'is empty: it'} must be ${format}.`);
  }
  return env;
}

/** Refuse a manifest that is not the planned package, or that would change how npm publishes it. */
export function checkManifest(manifest, { NAME, VERSION, DIST_TAG, ACCESS, PROVENANCE }) {
  if (!manifest || typeof manifest !== 'object') throw new Error('package.json is not an object.');
  if (manifest.name !== NAME || manifest.version !== VERSION) {
    throw new Error(`The tarball holds ${JSON.stringify(manifest.name)} ${JSON.stringify(manifest.version)}, not ${NAME} ${VERSION}.`);
  }
  for (const key of ['tag', 'dist', 'deprecated']) {
    if (Object.hasOwn(manifest, key)) throw new Error(`package.json has a top-level "${key}", which npm would use to publish: remove it.`);
  }
  const config = manifest.publishConfig;
  if (config === undefined) return;
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('publishConfig must be an object.');
  const expected = new Map([
    ['registry', REGISTRY],
    ['access', ACCESS],
    ['tag', DIST_TAG],
    ['provenance', PROVENANCE === 'true'],
  ]);
  for (const [key, value] of Object.entries(config)) {
    // Settings of pnpm that it leaves in a packed manifest; npm ignores them.
    if (['directory', 'executableFiles', 'linkDirectory'].includes(key)) continue;
    if (!expected.has(key)) throw new Error(`publishConfig.${key} is not allowed.`);
    const got = key === 'registry' && typeof value === 'string' ? value.replace(/\/?$/, '/') : value;
    if (got !== expected.get(key)) throw new Error(`publishConfig.${key} is ${JSON.stringify(value)}, not ${JSON.stringify(expected.get(key))}.`);
  }
}

export function main(env = process.env, { write = (text) => writeSync(1, text), spawn = spawnSync, args = [] } = {}) {
  if (args.length > 0) throw new Error('npm-publish.mjs takes no arguments: it reads its input from the environment.');
  const input = readInputs(env);
  const { TARBALL, NAME, VERSION, DIST_TAG, ACCESS } = input;
  checkFileName(path.basename(TARBALL));
  if (!lstatSync(TARBALL).isFile()) throw new Error('TARBALL is not a plain file.');
  checkManifest(readManifest(TARBALL), input);

  for (let dir = path.resolve(input.RUNNER_TEMP); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) throw new Error(`RUNNER_TEMP is in a git repository: ${dir} holds a .git.`);
    if (dir === path.dirname(dir)) break;
  }
  const own = mkdtempSync(path.join(input.RUNNER_TEMP, 'npm-publish-'));
  try {
    const [cwd, home] = ['work', 'home'].map((name) => path.join(own, name));
    mkdirSync(cwd);
    mkdirSync(home);
    const flags = ['--ignore-scripts', '--tag', DIST_TAG, '--access', ACCESS, '--registry', REGISTRY];
    const config = ['--prefix', cwd, '--userconfig', path.join(home, 'user.npmrc'), '--globalconfig', path.join(home, 'global.npmrc')];
    if (input.PROVENANCE === 'true') flags.push('--provenance');
    const passed = Object.fromEntries(PASSED.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
    const result = spawn('npm', ['publish', TARBALL, ...flags, ...config], {
      cwd,
      env: { ...passed, HOME: home, TMPDIR: home, NODE_DISABLE_COMPILE_CACHE: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 2 ** 26,
    });
    const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    const clean = (text) => (token ? String(text ?? '').replaceAll(token, '***') : String(text ?? ''));
    withCommandsStopped(write, () => write(`${clean(result.stdout)}\n${clean(result.stderr)}\n`));
    if (result.error) throw new Error(`npm did not run to its end: ${clean(errorText(result.error))}`);
    if (result.status !== 0) throw new Error(`npm publish failed for ${NAME}@${VERSION} (${result.signal ?? `exit ${result.status}`}). Its output is above. If it says ENEEDAUTH, npmjs did not accept this run's OIDC token: check the package's Trusted Publisher.`);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
  write(`Published ${NAME}@${VERSION} with the dist-tag ${DIST_TAG}.\n`);
}

if (runDirectly(import.meta.url)) {
  try {
    main(process.env, { args: process.argv.slice(2) });
  } catch (error) {
    writeSync(1, `::error::${escapeData(errorText(error))}\n`);
    process.exitCode = 1;
  }
}
