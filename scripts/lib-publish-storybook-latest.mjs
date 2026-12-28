#!/usr/bin/env node
/**
 * lib-publish storybook-deploy (.github#125): deploy only when this release
 * is still the newest, so re-running an old run's failed jobs (or a
 * resume_tag of an old release) never puts an older Storybook back in
 * production.
 *
 * Env:
 *   TAG                the release tag this run built (needs.plan.outputs.tag)
 *   TAG_PREFIX         inputs.tag_prefix (default v)
 *   GITHUB_REPOSITORY  owner/name
 *   GITHUB_API_URL     default https://api.github.com
 *   GH_TOKEN           token with contents: read
 *   GITHUB_OUTPUT      newest=true|false and latest=<tag> are appended
 *
 * Reads the repository's tags with the GitHub REST API (Node's fetch, no
 * dependencies). Exit 1 when the tags cannot be read or TAG is not a
 * release tag.
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkTagPrefix } from './lib-release.mjs';
import { errorText, escapeData, printable } from './workflow-command.mjs';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** [major, minor, patch] for `${prefix}X.Y.Z`, else null (prereleases too). */
export function parseTag(tag, prefix) {
  const m = new RegExp(`^${escape(prefix)}(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$`).exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** { newest, latest }: is `tag` the highest release tag among `tags`? */
export function newestRelease(tag, tags, prefix = 'v') {
  const own = parseTag(tag, prefix);
  if (!own) throw new Error(`TAG '${tag}' is not a ${prefix}X.Y.Z release tag.`);
  let latest = tag;
  let best = own;
  for (const name of tags) {
    const v = parseTag(name, prefix);
    if (v && cmp(v, best) > 0) {
      best = v;
      latest = name;
    }
  }
  return { newest: latest === tag, latest };
}

/** Every tag name under refs/tags/<prefix>, following Link pagination. */
export async function listTags({ api, repo, token, prefix, fetchImpl = fetch }) {
  const names = [];
  let url = `${api}/repos/${repo}/git/matching-refs/tags/${encodeURIComponent(prefix)}?per_page=100`;
  while (url) {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!res.ok) throw new Error(`GET ${url} returned ${res.status}.`);
    for (const ref of await res.json()) {
      if (typeof ref?.ref === 'string' && ref.ref.startsWith('refs/tags/')) names.push(ref.ref.slice('refs/tags/'.length));
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '');
    url = next ? next[1] : null;
  }
  return names;
}

async function main(env = process.env) {
  // The same check lib-release applies (.github#261): an unchecked prefix
  // let a TAG holding a newline match and reach GITHUB_OUTPUT as latest=.
  const prefix = checkTagPrefix(env.TAG_PREFIX || 'v');
  const tags = await listTags({
    api: env.GITHUB_API_URL || 'https://api.github.com',
    repo: env.GITHUB_REPOSITORY,
    token: env.GH_TOKEN,
    prefix,
  });
  const { newest, latest } = newestRelease(env.TAG ?? '', tags, prefix);
  if (newest) {
    console.log(`OK ${printable(env.TAG)} is the newest release; deploying its Storybook.`);
  } else {
    console.log(`::notice::${escapeData(env.TAG)} is older than ${escapeData(latest)}; its Storybook is not deployed, so production keeps the newer one.`);
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `newest=${newest}\nlatest=${latest}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(`::error::${escapeData(errorText(err))} Nothing was deployed; the packages are already published.`);
    process.exit(1);
  });
}
