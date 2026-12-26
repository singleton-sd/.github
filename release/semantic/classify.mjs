#!/usr/bin/env node
// semantic-release's commit analysis and release notes for lib-publish.yml's
// read-only plan job (.github#101). lib-publish keeps its own shared
// version, retries, recovery record and atomic annotated-tag push
// (scripts/lib-release.mjs); this only decides the bump and writes the notes.
//
//   classify  commits since the latest <prefix>X.Y.Z tag -> increment=patch|minor|breaking|none
//   notes     notes for VERSION from those commits -> notes (multi-line output)
//
// Inputs come from env (TAG_PREFIX, VERSION, REPOSITORY_URL); git runs in the
// current directory. No token is used or needed.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { errorText, escapeData, withCommandsStopped } from '../../scripts/workflow-command.mjs';
import { hardenGitEnv } from './git-env.mjs';

const TAG_PREFIX_RE = /^(?:[a-z0-9][a-z0-9-]*-)?v$/;
const PRESET = { preset: 'conventionalcommits' };
const quiet = { log() {}, error() {}, warn() {}, success() {} };

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: hardenGitEnv(process.env), maxBuffer: 64 * 1024 * 1024 }).trim();

export function latestTag(cwd, prefix) {
  if (!TAG_PREFIX_RE.test(prefix)) throw new Error(`Invalid tag_prefix '${prefix}': use 'v' or '<name>-v'.`);
  const versions = git(cwd, ['tag', '--list', `${prefix}*`])
    .split('\n')
    .map((t) => t.slice(prefix.length))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort(semver.compare);
  const version = versions.at(-1);
  return version ? { version, gitTag: `${prefix}${version}` } : null;
}

/** Commits since `since` (a tag, or the start), oldest last, without release commits. */
export function commitsSince(cwd, since) {
  const SEP = '\x1e';
  const FIELD = '\x1f';
  const out = git(cwd, ['log', since ? `${since}..HEAD` : 'HEAD', `--format=%H${FIELD}%cI${FIELD}%B${SEP}`]);
  return out
    .split(SEP)
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((raw) => {
      const [hash, committerDate, message] = raw.split(FIELD);
      return { hash, committerDate, message: (message ?? '').trim(), subject: (message ?? '').split('\n')[0] };
    })
    .filter((c) => !/^chore\(release\)/i.test(c.subject));
}

/** patch | minor | breaking | none. A major is reported as 'breaking': lib-publish decides. */
export async function classify(commits) {
  // Loaded late so assertNode can explain an old Node before the import fails.
  const { analyzeCommits } = await import('@semantic-release/commit-analyzer');
  const type = await analyzeCommits(PRESET, { commits, logger: quiet, cwd: process.cwd() });
  if (type === 'major') return 'breaking';
  return type ?? 'none';
}

export async function notes({ commits, last, version, prefix, repositoryUrl }) {
  const { generateNotes } = await import('@semantic-release/release-notes-generator');
  return generateNotes(PRESET, {
    commits,
    logger: quiet,
    cwd: process.cwd(),
    options: { repositoryUrl },
    lastRelease: last ?? {},
    nextRelease: { version, gitTag: `${prefix}${version}` },
  });
}

function setOutput(name, value) {
  const text = String(value);
  // Multi-line values (the notes) hold commit text: commands stay stopped
  // while it is echoed (.github#247).
  if (text.includes('\n')) withCommandsStopped((line) => process.stdout.write(line), () => console.log(`${name}:\n${text}`));
  else console.log(`${name}: ${text}`);
  if (!process.env.GITHUB_OUTPUT) return;
  if (text.includes('\n')) {
    const delimiter = `EOF_${randomBytes(8).toString('hex')}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
  } else {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${text}\n`);
  }
}

// GitHub release bodies stop at 125000 characters; the record line follows.
export const NOTES_LIMIT = 100_000;

export function capNotes(text) {
  if (text.length <= NOTES_LIMIT) return text;
  return `${text.slice(0, NOTES_LIMIT)}\n\n…notes truncated at ${NOTES_LIMIT} characters.`;
}

export function assertNode(version = process.versions.node) {
  if (!semver.satisfies(version, '>=20.8.1')) {
    throw new Error(`semantic-release's analyzer needs Node 20.8.1 or later; the caller's Node is ${version}. Raise .nvmrc (docs/versions.md).`);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  assertNode();
  const cwd = process.cwd();
  const prefix = env.TAG_PREFIX || 'v';
  const last = latestTag(cwd, prefix);
  const commits = commitsSince(cwd, last?.gitTag);
  if (argv[0] === 'classify') {
    setOutput('increment', await classify(commits));
    return;
  }
  if (argv[0] === 'notes') {
    const version = semver.valid(env.VERSION ?? '');
    if (!version) throw new Error(`VERSION '${env.VERSION ?? ''}' is not X.Y.Z.`);
    setOutput('notes', capNotes(await notes({ commits, last, version, prefix, repositoryUrl: env.REPOSITORY_URL || undefined })));
    return;
  }
  throw new Error(`Unknown command '${argv[0] ?? ''}'. Use classify or notes.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  });
}
