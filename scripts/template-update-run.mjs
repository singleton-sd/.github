#!/usr/bin/env node
/**
 * The steps of app-template-update.yml that talk to GitHub (.github#550).
 *
 * Usage: node template-update-run.mjs audit|plan|publish
 *
 * audit    fail when the write App changed any branch but its own in the last
 *          7 days (handbook rules/ci.md, "Template updater").
 * plan     compare the repo with the template's newest release and decide what
 *          to write. Writes nothing to GitHub. Makes the commit in the clone of
 *          the template, and puts the decision in $PLAN_DIR/plan.json.
 * publish  do what plan decided: push the branch and open or update the one
 *          PR, or open or update the one issue.
 *
 * Env: GITHUB_REPOSITORY, APP_SLUG (of the write App),
 *   GH_TOKEN (for this repo: read permissions in audit and plan, write in
 *   publish), TEMPLATE, SITE_DIR (the checkout), PLAN_DIR (empty folder below
 *   RUNNER_TEMP), DRY_RUN; SOURCE_TOKEN (plan: releases of the template).
 *   git gets its token from git-auth-include.sh, never from here.
 *
 * It never merges, never pushes to the default branch and never force-pushes.
 * It deletes its own branch only when no pull request is open for it.
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Stop, TEMPLATES, baseOf, cloneTemplate, compare, describe, git, isAncestor, plan, releasesOf, withObjects,
} from "./template-update.mjs";
import { runDirectly } from "./run-directly.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

export const BRANCH = "template-update";

/** A small client for one repo. Every refusal is an error with its reason. */
export function client(token, repository, { fetch = globalThis.fetch } = {}) {
  return async (method, path, body) => {
    let response;
    try {
      response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "template-update",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body && JSON.stringify(body),
        redirect: "error",
      });
    } catch (error) {
      throw new Stop(`GitHub could not be reached for ${method} ${path}: ${error.cause?.message ?? error.message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      let message = text.slice(0, 300);
      try {
        message = JSON.parse(text).message;
      } catch {}
      throw new Stop(`GitHub refused ${method} ${path} on ${repository}: HTTP ${response.status} ${message}`);
    }
    return { data: text ? JSON.parse(text) : undefined, link: response.headers.get("link") ?? "" };
  };
}

/** Every item of a list, over all its pages. */
async function all(api, path) {
  const items = [];
  for (let next = path; next; ) {
    const { data, link } = await api("GET", next);
    items.push(...data);
    const url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
    next = url && url.replace(/^https:\/\/api\.github\.com\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)/, "");
  }
  return items;
}

/** What the App did to other branches than its own in the last 7 days: nothing is right. */
export async function audit({ api, bot }) {
  const activity = await all(api, "/activity?time_period=week&per_page=100");
  const found = activity.filter((entry) => entry.actor?.login === bot && entry.ref !== `refs/heads/${BRANCH}`);
  if (found.length > 0) {
    throw new Stop(
      `${bot} changed a branch that is not its own, which it must never do. No update was made. Check these, then revoke the App's key if nobody can explain them:\n${found
        .map((entry) => `${entry.timestamp} ${entry.activity_type} ${entry.ref} ${entry.before} -> ${entry.after}`)
        .join("\n")}`,
    );
  }
}

// GitHub refuses a body of more than 65,536 characters: see the limits below.
const marker = (kind, value) => `<!-- template-update:${kind}=${value} -->`;
const markerOf = (kind, body) => new RegExp(`<!-- template-update:${kind}=([0-9a-f]+) -->`).exec(body ?? "")?.[1];

/** Text of the template in a fence, so that no #12, @name or "closes" in it does anything here. */
function fenced(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

// Cut before the fence goes around it, so that the fence is always closed.
const list = (lines, max = 15_000) => fenced(limit(lines.join("\n"), max));
function limit(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[cut: too long]`;
}

const FOOTER = "_Opened by `app-template-update.yml` of [singleton-sd/.github](https://github.com/singleton-sd/.github/blob/main/docs/template-update.md). A later run rewrites this text, so put notes in a comment._";

function manualText(manual) {
  if (manual.length === 0) return "";
  return `## Look at these by hand\n\nThe template also changed these files. This repo's versions are as they were, except for the files marked as added or removed. Copy what matters.\n\n${list(manual.map(describe), 15_000)}\n\n`;
}

export function pullText({ template, from, target, manual, notes, issue }) {
  const body = `Updates the template files of this repo to \`${template}\` v${target.version}. Nothing was changed in the same place on both sides.

- All changes in the template: <https://github.com/singleton-sd/${template}/compare/${from}...v${target.version}>
${issue ? `- Closes #${issue}\n` : ""}
${manualText(manual)}## Release notes of the template

${notes ? fenced(limit(notes, 25_000)) : "None."}

---
${FOOTER}
${marker("target", target.sha)}`;
  return { title: `chore(template): update to ${template} v${target.version}`, body };
}

export function issueText({ template, from, target, conflicts, manual, pull }) {
  const key = createHash("sha256").update(JSON.stringify([target.sha, conflicts])).digest("hex");
  const body = `## Why

\`${template}\` v${target.version} and this repo changed the same places. The updater changed nothing, and this repo gets no template update until somebody solves it.

- This repo is at template commit \`${from}\`${pull ? ` (on the branch of the open update #${pull})` : ""}.
- All changes in the template: <https://github.com/singleton-sd/${template}/compare/${from}...v${target.version}>

## Files with a conflict

${list(conflicts)}

## What to do

Merge these files by hand in one PR: keep what this product needs and take the template's fix. If the repo should own a file from now on, add it with a reason to \`template-own-paths.json\`. Set \`.template-version\` to \`${target.sha}\` in the same PR. Steps: [docs/template-update.md](https://github.com/singleton-sd/.github/blob/main/docs/template-update.md#a-conflict-issue).

${manualText(manual)}---
${FOOTER}
${marker("conflict", key)}`;
  return { title: `Merge ${template} v${target.version} by hand: it conflicts with this repo`, body, key };
}

/** The notes of the releases after `base`, newest first. */
async function notesSince({ sourceApi, clone, base, target }) {
  const releases = await all(sourceApi, "/releases?per_page=100");
  const wanted = new Set(
    releasesOf(clone).filter(
      (version) => compare(version, target.version) <= 0 && !isAncestor(clone, `refs/tags/v${version}^{commit}`, base),
    ),
  );
  return releases
    .filter((release) => wanted.has(release.tag_name?.replace(/^v/, "")))
    .sort((a, b) => compare(b.tag_name.slice(1), a.tag_name.slice(1)))
    .map((release) => `${release.tag_name}\n\n${(release.body ?? "").trim()}`)
    .join("\n\n");
}

/**
 * Decide what to write. Returns {action, reason, ...}; action is one of
 * none, create-pull, update-pull, create-issue, update-issue.
 */
export async function decide({ api, sourceApi, bot, owner, branch, template, clone, site }) {
  const env = withObjects(site);
  const ref = (name) => {
    try {
      return git(["-C", site, "rev-parse", "--verify", "--quiet", `${name}^{commit}`]).trim();
    } catch {
      return undefined;
    }
  };
  const main = ref(`refs/remotes/origin/${branch}`);
  if (!main) throw new Stop(`The checkout has no origin/${branch}: check out the full history.`);
  const head = ref(`refs/remotes/origin/${BRANCH}`);
  const mainBase = baseOf({ clone, env }, main);

  const everyPull = await all(api, `/pulls?state=all&head=${owner}:${BRANCH}&per_page=100`);
  const pulls = everyPull.filter((pull) => pull.user?.login === bot && pull.base?.ref === branch);
  const other = everyPull.find((pull) => pull.state === "open" && !pulls.includes(pull));
  if (other) {
    throw new Stop(`#${other.number} uses the branch ${BRANCH}, but it is not an update PR into ${branch}. Close it, or move it to another branch.`);
  }
  const open = pulls.find((pull) => pull.state === "open");
  const issues = (await all(api, `/issues?state=all&creator=${encodeURIComponent(bot)}&per_page=100`)).filter(
    (issue) => !issue.pull_request && issue.user?.login === bot && markerOf("conflict", issue.body),
  );
  const openIssue = issues.find((issue) => issue.state === "open");

  if (open) {
    if (head !== open.head.sha) throw new Stop(`The branch of #${open.number} changed during this run. Run it again.`);
    const headBase = baseOf({ clone, env }, head);
    if (headBase !== mainBase && !isAncestor(clone, mainBase, headBase)) {
      throw new Stop(`${branch} already has a newer template than the open update #${open.number}. Close #${open.number} and delete its branch; the next run opens a new one.`);
    }
  }
  const start = open ? head : main;
  // The own paths of both: a path may be added to main while the PR is open.
  const result = plan({ clone, repo: site, commit: start, ownAlso: main });
  const { target } = result;
  const common = { target, base: result.base };

  if (result.status === "current") {
    return { ...common, action: "none", reason: open
        ? `#${open.number} already updates this repo to v${target.version}.`
        : `This repo already has ${template} v${target.version}.${openIssue ? ` #${openIssue.number} is solved: close it.` : ""}` };
  }
  // What the PR says counts from the default branch, also when it starts from
  // an older update that is still open.
  const manual = open ? plan({ clone, repo: site, commit: main }).manual : result.manual;

  if (result.status === "conflict") {
    const text = issueText({ template, from: result.base, target, conflicts: result.conflicts, manual, pull: open?.number });
    const found = { ...common, conflicts: result.conflicts, title: text.title, body: text.body };
    if (openIssue) {
      const same = openIssue.body?.trim() === text.body.trim() && openIssue.title === text.title;
      return { ...found, number: openIssue.number, action: same ? "none" : "update-issue", reason: `v${target.version} conflicts with this repo: #${openIssue.number}.` };
    }
    const closed = issues.find((issue) => markerOf("conflict", issue.body) === text.key);
    if (closed) return { ...found, action: "none", reason: `v${target.version} still conflicts with this repo, but #${closed.number} about it was closed. Reopen it if that was a mistake.` };
    return { ...found, action: "create-issue", reason: `v${target.version} conflicts with this repo.` };
  }

  const declined = !open && pulls.find((pull) => !pull.merged_at && markerOf("target", pull.body) === target.sha);
  if (declined) return { ...common, action: "none", reason: `#${declined.number} for v${target.version} was closed without a merge. The next release opens a new one. Reopen it if that was a mistake.` };

  // A branch without an open PR: of a merged or closed PR, or left by a run
  // that was stopped. Only those may be replaced.
  let stale;
  if (!open && head) {
    const ours = git(["-C", site, "log", "-1", "--format=%(trailers:key=Template-Update,valueonly)", head]).trim();
    if (!ours && !pulls.some((pull) => pull.head.sha === head)) {
      throw new Stop(`The branch ${BRANCH} has commits that are in no update PR. Move them to another branch and delete it.`);
    }
    stale = head;
  }
  const notes = await notesSince({ sourceApi, clone, base: mainBase, target });
  const text = pullText({ template, from: mainBase, target, manual, notes, issue: openIssue?.number });
  const person = { name: bot, email: `${bot}@users.noreply.github.com` };
  const commit = git(
    [`--git-dir=${clone}`, "-c", "commit.gpgSign=false", "commit-tree", "-p", start, "-F", "-", result.tree],
    {
      input: `${text.title}\n\nTemplate-Update: ${target.sha}\n`,
      env: {
        ...env,
        ...{ GIT_AUTHOR_NAME: person.name, GIT_AUTHOR_EMAIL: person.email },
        ...{ GIT_COMMITTER_NAME: person.name, GIT_COMMITTER_EMAIL: person.email },
      },
    },
  ).trim();
  return { ...common, ...text, commit, stale, number: open?.number, action: open ? "update-pull" : "create-pull", reason: `Updates this repo to v${target.version}.` };
}

/** Do what `decide` returned. `push(commit)` pushes it to BRANCH, unforced. */
export async function publish({ api, push, owner, branch, decision }) {
  const { action, number, title, body, commit, stale } = decision;
  if (action === "create-issue") {
    return (await api("POST", "/issues", { title, body, labels: ["priority:P2"] })).data.html_url;
  }
  if (action === "update-issue") {
    return (await api("PATCH", `/issues/${number}`, { title, body })).data.html_url;
  }
  if (action === "update-pull") {
    // The text first: when the push fails, the next run does both again.
    const { data } = await api("PATCH", `/pulls/${number}`, { title, body });
    push(commit);
    return data.html_url;
  }
  if (action !== "create-pull") return undefined;
  if (stale) await api("DELETE", `/git/refs/heads/${BRANCH}`);
  push(commit);
  try {
    return (await api("POST", "/pulls", { title, body, head: BRANCH, base: branch })).data.html_url;
  } catch (error) {
    // The PR may exist although the reply got lost. Deleting the branch would close it.
    let open;
    try {
      open = (await api("GET", `/pulls?state=open&head=${owner}:${BRANCH}&per_page=100`)).data[0];
      if (!open) await api("DELETE", `/git/refs/heads/${BRANCH}`);
    } catch (second) {
      throw new Stop(`${error.message}\nThe branch ${BRANCH} was left as it is; the next run uses or replaces it. ${second.message}`);
    }
    if (open) return open.html_url;
    throw new Stop(`${error.message}\nThe branch ${BRANCH} was removed again.`);
  }
}

function required(env, name) {
  if (!env[name]) throw new Stop(`${name} is not set.`);
  return env[name];
}

export async function main(mode, env = process.env, { fetch, log = console.log, url, remote } = {}) {
  const repository = required(env, "GITHUB_REPOSITORY");
  const bot = `${required(env, "APP_SLUG")}[bot]`;
  const owner = repository.split("/")[0];
  const api = client(required(env, "GH_TOKEN"), repository, { fetch });
  const summary = (text) => {
    for (const line of text.split("\n")) log(`| ${printable(line)}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
  };
  const output = (name, value) => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  };
  if (mode === "audit") {
    await audit({ api, bot });
    summary(`\`${bot}\` changed no branch but \`${BRANCH}\` in the last 7 days.`);
    return;
  }
  const file = join(required(env, "PLAN_DIR"), "plan.json");
  const site = required(env, "SITE_DIR");
  if (mode === "plan") {
    const template = required(env, "TEMPLATE");
    if (!TEMPLATES.includes(template)) throw new Stop(`TEMPLATE must be one of: ${TEMPLATES.join(", ")}.`);
    // From the API: the payload of a schedule event has no repository.
    const branch = (await api("GET", "")).data.default_branch;
    const sourceApi = client(required(env, "SOURCE_TOKEN"), `singleton-sd/${template}`, { fetch });
    const clone = cloneTemplate(url ?? `https://github.com/singleton-sd/${template}.git`, env.PLAN_DIR);
    const decision = await decide({ api, sourceApi, bot, owner, branch, template, clone, site });
    writeFileSync(file, JSON.stringify({ ...decision, clone, branch }));
    const write = decision.action !== "none" && env.DRY_RUN !== "true";
    output("action", decision.action);
    output("write", write);
    summary(`${decision.reason}${decision.action === "none" ? "" : `\n\nTo do: ${decision.action}${write ? "" : " (dry run: nothing is written)"}.`}`);
    if (decision.conflicts) summary(list(decision.conflicts));
    return decision;
  }
  if (mode === "publish") {
    const decision = JSON.parse(readFileSync(file, "utf8"));
    const push = (commit) =>
      git(
        [
          ...[`--git-dir=${decision.clone}`, "-c", "core.hooksPath=/dev/null", "push", "--quiet", "--no-follow-tags"],
          ...[remote ?? `https://github.com/${repository}.git`, `${commit}:refs/heads/${BRANCH}`],
        ],
        { env: { ...withObjects(site), GIT_TERMINAL_PROMPT: "0" } },
      );
    const link = await publish({ api, push, owner, branch: decision.branch, decision });
    output("url", link);
    summary(`Done: ${link}`);
    return link;
  }
  throw new Stop("The mode must be audit, plan or publish.");
}

if (runDirectly(import.meta.url)) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exitCode = 1;
  }
}
