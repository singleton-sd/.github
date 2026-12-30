/**
 * Commit a folder to a branch, and optionally tag it, through GitHub's REST
 * git-data API (.github#440 step 2, .github#450). It replaces `git push` in
 * jobs that hold a write token: git reads config, hooks and bare
 * repositories from folders that untrusted bytes can reach.
 *
 * Usage: node git-data.mjs   (no arguments: one is refused)
 * Env:
 *   GH_TOKEN               a token with contents: write on the repository. It
 *                          goes to https://api.github.com only.
 *   GITHUB_REPOSITORY      owner/name, set by the runner.
 *   RUNNER_TEMP            set by the runner.
 *   ARTIFACT_DIR           the folder to commit, below RUNNER_TEMP. It goes
 *                          through verify-artifacts.mjs first, with its rules.
 *   TARGET_BRANCH          an existing branch, without refs/heads/.
 *   BASE_SHA               the commit the branch must be at.
 *   COMMIT_MESSAGE         one line, at most 200 characters.
 *   RELEASE_TAG            optional: vX.Y.Z or <name>-vX.Y.Z, made on the
 *                          commit. Leave it unset for no tag: an empty value
 *                          is refused, since a missing job output is empty.
 *   MAX_FILES_PER_COMMIT   optional: with more files than this, make several
 *                          commits. The branch still moves once, to the last.
 *                          It limits the size of a tree, not the number of
 *                          requests: each different file is one, and GitHub
 *                          documents 80 requests that create content a minute
 *                          and 500 an hour.
 *   GITHUB_OUTPUT          optional: gets `commit=` (what the branch is at)
 *                          and `pushed=` (whether this run moved it).
 *
 * The files are added on top of BASE_SHA's tree, over any file of the same
 * path; no file is deleted. If they change nothing there is no commit, and a
 * tag goes on BASE_SHA. No author or committer is sent, so GitHub fills them
 * in from the token. An executable file stays one, but a GitHub artifact does
 * not keep that bit, so a file from an artifact is committed without it.
 *
 * verify-artifacts.mjs checks the shape of the folder only. Which paths may
 * change, and what is in them, is for the caller to check first.
 *
 * The branch update is never forced, and the tag comes after it, so a moved
 * branch gets no tag. The API cannot do both at once: when a run stops
 * between them, run it again with the same input. It finds its own commits
 * by parent, tree and message, and only adds the tag. If the branch has
 * moved on by then, it stops.
 *
 * Node's standard library only, and it starts no process.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runDirectly } from './run-directly.mjs';
import { main as verifyArtifact } from './verify-artifacts.mjs';
import { errorText, escapeData, printable } from './workflow-command.mjs';

const API = 'https://api.github.com';
const SHA = /^[0-9a-f]{40}$/;
/** Waits before each retry, in seconds. A rate limit gets the second list: GitHub asks for a minute or more. */
const WAITS = [1, 4, 15];
const RATE_WAITS = [60, 120, 240];
/** The longest wait GitHub may ask for; a longer one fails at once. */
const MAX_WAIT = 600;
const REQUEST_MS = 120_000;

/** git's rules for a branch name, on a small set of characters. */
function isBranch(name) {
  return /^[A-Za-z0-9._/-]{1,200}$/.test(name) && !name.startsWith('-') && !/\.\.|\.$/.test(name) && name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

const FORMATS = {
  GH_TOKEN: ['a GitHub token', (v) => /^[A-Za-z0-9_.-]{1,1000}$/.test(v)],
  GITHUB_REPOSITORY: ['owner/name', (v) => /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(v)],
  TARGET_BRANCH: ['a branch name without refs/heads/', (v) => isBranch(v) && !v.startsWith('refs/')],
  BASE_SHA: ['a full commit SHA', (v) => SHA.test(v)],
  COMMIT_MESSAGE: ['one line of 1 to 200 characters, with no control character and no space at either end', (v) => /^[^\p{Cc}\p{Zl}\p{Zp}\p{Cs}]{1,200}$/u.test(v) && v.trim() === v],
  RELEASE_TAG: ['vX.Y.Z or <name>-vX.Y.Z', (v) => /^([a-z0-9][a-z0-9-]*-)?v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)],
  MAX_FILES_PER_COMMIT: ['a whole number from 1 to 99999', (v) => /^[1-9]\d{0,4}$/.test(v)],
};
const OPTIONAL = new Set(['RELEASE_TAG', 'MAX_FILES_PER_COMMIT']);

/** Every value in its format, or an error that does not show the value: one of them is the token. */
export function readInputs(env) {
  const out = {};
  for (const [name, [format, ok]] of Object.entries(FORMATS)) {
    const value = env[name];
    if (value === undefined && OPTIONAL.has(name)) continue;
    if (!ok(value ?? '')) throw new Error(`${name} ${value ? 'has the wrong format: it' : 'is empty: it'} must be ${format}.`);
    out[name] = value;
  }
  return out;
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** Seconds GitHub asks to wait, or undefined when this is no rate limit. */
function rateLimit(response, message, attempt) {
  const after = Number(response.headers.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(after)) return Math.max(after, 1);
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(response.headers.get('x-ratelimit-reset') ?? Number.NaN);
    if (Number.isFinite(reset)) return Math.max(Math.ceil(reset - Date.now() / 1000) + 1, 1);
  }
  return response.status === 429 || /rate limit/i.test(message) ? RATE_WAITS[attempt] : undefined;
}

/** request(method, path, body): the parsed answer, after retries on 403, 429, 5xx and network errors. */
export function client(token, repository, { fetch = globalThis.fetch, wait = (seconds) => sleep(seconds * 1000), log = console.log } = {}) {
  // An answer could repeat what was sent, the token included.
  const clean = (text) => printable(String(text).replaceAll(token, '***')).slice(0, 300);
  return async (method, route, body) => {
    const what = `${method} ${route}`;
    for (let attempt = 0; ; attempt += 1) {
      let error;
      let seconds = WAITS[attempt];
      try {
        const response = await fetch(`${API}/repos/${repository}/${route}`, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'singleton-sd-git-data',
            'x-github-api-version': '2022-11-28',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body && JSON.stringify(body),
          // A renamed repository redirects: stop, and never send the token on.
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_MS),
        });
        const text = await response.text();
        if (response.ok) return JSON.parse(text);
        let message = text;
        try {
          message = JSON.parse(text).message ?? text;
        } catch {
          // Not JSON, such as a proxy's error page: shown as it is.
        }
        error = new ApiError(`${what} failed with ${response.status}: ${clean(message)}`, response.status);
        if (response.status !== 403 && response.status !== 429 && response.status < 500) throw error;
        const asked = rateLimit(response, message, Math.min(attempt, RATE_WAITS.length - 1));
        if (asked > MAX_WAIT) throw new ApiError(`${error.message} (GitHub asks to wait ${asked} s, over the limit of ${MAX_WAIT} s)`, response.status);
        if (asked !== undefined && seconds !== undefined) seconds = asked;
      } catch (caught) {
        if (caught instanceof ApiError) throw caught;
        error = new Error(`${what} failed: ${clean(errorText(caught))}${caught?.cause ? ` (${clean(errorText(caught.cause))})` : ''}`);
      }
      if (seconds === undefined) throw new Error(`${error.message} (after ${attempt + 1} attempts)`);
      log(`Retrying in ${seconds} s: ${error.message}`);
      await wait(seconds);
    }
  };
}

/** The files below dir, sorted, as { rel, mode, data() }. verify-artifacts.mjs has refused everything else. */
function listFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { rel: path.relative(dir, file), mode: lstatSync(file).mode & 0o100 ? '100755' : '100644', data: () => readFileSync(file) };
    })
    .sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

const shaOf = (answer, what) => {
  if (!SHA.test(answer?.sha ?? '')) throw new Error(`GitHub's answer for ${what} has no SHA.`);
  return answer.sha;
};

/** Where a ref is, or undefined when there is none. */
async function readRef(request, ref) {
  try {
    const answer = await request('GET', `git/ref/${ref}`);
    if (answer?.ref !== `refs/${ref}` || answer.object?.type !== 'commit') throw new Error(`refs/${ref} is not a plain ref to a commit.`);
    return shaOf(answer.object, `refs/${ref}`);
  } catch (error) {
    if (error.status === 404) return undefined;
    throw error;
  }
}

async function makeTrees(request, files, baseTree, size) {
  const trees = [];
  const stored = new Set();
  let last = baseTree;
  for (let at = 0; at < files.length; at += size) {
    const tree = [];
    for (const { rel, mode, data } of files.slice(at, at + size)) {
      const bytes = data();
      const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      // Two files with the same bytes are one blob.
      if (!stored.has(sha)) {
        const answer = shaOf(await request('POST', 'git/blobs', { content: bytes.toString('base64'), encoding: 'base64' }), 'a blob');
        if (answer !== sha) throw new Error(`GitHub stored ${printable(rel)} as ${answer}, not ${sha}.`);
        stored.add(sha);
      }
      tree.push({ path: rel, mode, type: 'blob', sha });
    }
    const sha = shaOf(await request('POST', 'git/trees', { base_tree: last, tree }), 'a tree');
    // Files the branch already has make no commit.
    if (sha !== last) trees.push(sha);
    last = sha;
  }
  return trees;
}

/** Whether head is the last of the commits an earlier run made from base with these trees and messages. */
async function isOurs(request, head, base, trees, messages) {
  let at = head;
  for (let i = trees.length - 1; i >= 0; i -= 1) {
    const commit = await request('GET', `git/commits/${at}`);
    if (commit.message !== messages[i] || commit.tree?.sha !== trees[i] || commit.parents?.length !== 1) return false;
    at = shaOf(commit.parents[0], 'a parent');
  }
  return trees.length > 0 && at === base;
}

export async function main(env = process.env, { log = console.log, args = [], ...net } = {}) {
  if (args.length > 0) throw new Error('git-data.mjs takes no arguments: its input is in the environment.');
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repository, TARGET_BRANCH: branch, BASE_SHA: base, COMMIT_MESSAGE: message, RELEASE_TAG: tag, MAX_FILES_PER_COMMIT: size } = readInputs(env);
  verifyArtifact({ RUNNER_TEMP: env.RUNNER_TEMP, ARTIFACT_DIR: env.ARTIFACT_DIR }, log);
  // Fail now, not after the branch has moved, when it can't be written.
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, '');
  const files = listFiles(env.ARTIFACT_DIR);
  const request = client(token, repository, { log, ...net });
  const head = `heads/${branch}`;
  const moved = (at) => new Error(`${branch} is at ${at ?? 'no commit: it does not exist, or the token cannot read it'}, not at BASE_SHA ${base}. Nothing was changed on it, and no tag was made.`);

  const before = await readRef(request, head);
  if (before === undefined) throw moved(before);
  const tagged = tag && (await readRef(request, `tags/${tag}`));
  const tagTaken = () => new Error(`The tag ${tag} already exists, at ${tagged}. It is not moved. This run changed nothing: ${branch} is at ${before}.`);
  // Stop before the uploads when the outcome is clear already.
  if (before !== base && (await request('GET', `git/commits/${before}`)).message !== message) throw moved(before);
  if (tagged && tagged !== before) throw tagTaken();
  const baseTree = shaOf((await request('GET', `git/commits/${base}`)).tree, 'the tree of BASE_SHA');
  const trees = await makeTrees(request, files, baseTree, size ? Number(size) : files.length);
  const messages = trees.map((_, i) => (i === trees.length - 1 ? message : `${message} (part ${i + 1} of ${trees.length})`));

  let commit = base;
  let pushed = false;
  if (before !== base) {
    if (!(await isOurs(request, before, base, trees, messages))) throw moved(before);
    log(`${branch} is already at ${before}, which an earlier run made from the same input.`);
    commit = before;
  }
  // The tag is at BASE_SHA and the branch would move away from it.
  if (tagged && before === base && trees.length > 0) throw tagTaken();
  if (before === base && trees.length > 0) {
    for (const [i, tree] of trees.entries()) commit = shaOf(await request('POST', 'git/commits', { message: messages[i], tree, parents: [commit] }), 'a commit');
    try {
      await request('PATCH', `git/refs/${head}`, { sha: commit, force: false });
    } catch (error) {
      // The update can have landed although its answer did not arrive.
      let now;
      try {
        now = await readRef(request, head);
      } catch {
        throw new Error(`${branch} may be at this run's commit ${commit}: look at it before you run this again. No tag was made. ${errorText(error)}`, { cause: error });
      }
      if (now === base) throw error;
      if (now !== commit) throw new Error(`${branch} moved during this run and is at ${now ?? 'no commit'}, not at BASE_SHA ${base}. No tag was made. This run's commit ${commit} is below it if the update landed first. ${errorText(error)}`, { cause: error });
    }
    pushed = true;
    log(`Moved ${branch} from ${base} to ${commit} (${files.length} file(s), ${trees.length} commit(s)).`);
  } else if (before === base) {
    log(`${branch} already holds these ${files.length} file(s): no commit.`);
  }
  if (tag && !tagged) {
    try {
      await request('POST', 'git/refs', { ref: `refs/tags/${tag}`, sha: commit });
    } catch (error) {
      let at;
      try {
        at = await readRef(request, `tags/${tag}`);
      } catch (unread) {
        throw new Error(`${branch} is at ${commit}, but this run can't tell whether the tag ${tag} was made: look at it before you run this again. ${errorText(error)} ${errorText(unread)}`, { cause: error });
      }
      if (at !== commit) throw new Error(`${branch} is at ${commit}, but ${at ? `someone else made the tag ${tag}, at ${at}. It is not moved.` : `the tag ${tag} was not made. Run this again with the same input.`} ${errorText(error)}`, { cause: error });
    }
    log(`Tagged ${commit} as ${tag}.`);
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `commit=${commit}\npushed=${pushed}\n`);
}

if (runDirectly(import.meta.url)) {
  try {
    await main(process.env, { args: process.argv.slice(2) });
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exitCode = 1;
  }
}
