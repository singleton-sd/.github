#!/usr/bin/env node
/**
 * Helpers for .github/workflows/pages-visual.yml (.github#127): find the
 * visual report for a pull request head, decide the visual-review gate, keep
 * the sticky preview comment and the pull request body block, and clean them
 * up when the pull request closes.
 *
 * The gate never trusts a label on its own (#95). It passes only when the
 * report for the exact head commit shows no changed or new pages, or when
 * the visual-accepted label is on the pull request AND was added after that
 * report was uploaded. A new commit gets a new report, so an older
 * acceptance no longer counts. Any other label leaves the verdict as it
 * was: every run of the gate recomputes it from the same facts.
 *
 * Usage (env driven, see pages-visual.yml):
 *   node scripts/pages-visual.mjs find-report | gate | comment | cleanup
 * Exit 0 pass, 1 gate failed or API error, 2 usage error.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Markers per report_name, so two sites in one repository keep their own. */
export function markers(reportName = "visual-report") {
  const id = String(reportName).replace(/[^A-Za-z0-9._-]/g, "");
  return {
    comment: `<!-- singleton-pages-visual:${id}:comment -->`,
    start: `<!-- singleton-pages-visual:${id}:start -->`,
    end: `<!-- singleton-pages-visual:${id}:end -->`,
  };
}
const DEFAULT = markers();
export const COMMENT_MARKER = DEFAULT.comment;
export const BLOCK_START = DEFAULT.start;
export const BLOCK_END = DEFAULT.end;
const MAX_ROUTES = 50;

/** A route from the report (pull request code) made safe for markdown. */
export function safeRoute(route) {
  const text = String(route ?? "").replace(/[^A-Za-z0-9/_.~%#?=&+:@-]/g, "?");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text || "?";
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** The report summary, or null when the manifest cannot be trusted. */
export function readSummary(manifest, headSha) {
  if (!manifest || typeof manifest !== "object") return { error: "the report has no manifest.json" };
  if (manifest.headSha !== headSha) {
    return { error: `the report is for ${String(manifest.headSha ?? "no commit").slice(0, 40)}, not the head ${headSha}` };
  }
  const s = manifest.summary;
  if (!s || typeof s.hasDiffs !== "boolean") return { error: "the report's summary.hasDiffs is not true or false" };
  const routes = (list) => (Array.isArray(list) ? list.slice(0, MAX_ROUTES).map(safeRoute) : []);
  const listed = (list) => Array.isArray(list) && list.length > 0;
  if (!s.hasDiffs && (count(s.changed) + count(s.new) > 0 || listed(s.changedRoutes) || listed(s.newRoutes))) {
    return { error: "the report's summary says no changes but counts or lists changed or new pages" };
  }
  return {
    hasDiffs: s.hasDiffs,
    changed: count(s.changed),
    added: count(s.new),
    unchanged: count(s.unchanged),
    changedRoutes: routes(s.changedRoutes),
    newRoutes: routes(s.newRoutes),
  };
}

/**
 * The gate. reportCreatedAt is when the report being read was uploaded;
 * labelAddedAt is the latest time the accept label was added (null if never).
 */
export function decide({ manifest, headSha, labelPresent, labelAddedAt, reportCreatedAt, label = "visual-accepted" }) {
  const summary = readSummary(manifest, headSha);
  if (summary.error) return { pass: false, accepted: false, reason: `Visual review cannot pass: ${summary.error}.` };
  if (!summary.hasDiffs) return { pass: true, accepted: false, summary, reason: "No changed or new pages against the base." };
  const reportTime = Date.parse(reportCreatedAt ?? "");
  const labelTime = Date.parse(labelAddedAt ?? "");
  if (labelPresent && Number.isFinite(reportTime) && Number.isFinite(labelTime) && labelTime >= reportTime) {
    return { pass: true, accepted: true, summary, reason: `${label} was added after the report for ${headSha} was uploaded.` };
  }
  if (labelPresent) {
    return {
      pass: false,
      accepted: false,
      summary,
      reason: `${label} was added before the report for ${headSha} existed, so it does not count. Review the new report, then remove and add ${label} again.`,
    };
  }
  return { pass: false, accepted: false, summary, reason: `Changed or new pages need review. Open the report, then add ${label} (no rebuild).` };
}

/** Artifacts with this name for this head commit, newest first. */
export function matchingArtifacts(artifacts, name, headSha) {
  return artifacts
    .filter((a) => a && a.name === name && a.workflow_run?.head_sha === headSha)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** The newest unexpired artifact with this name for this head commit. */
export function pickArtifact(artifacts, name, headSha) {
  return matchingArtifacts(artifacts, name, headSha).find((a) => !a.expired) ?? null;
}

/** The latest time the label was added, from the issue events. */
export function latestLabelTime(events, label) {
  let latest = null;
  for (const e of events) {
    if (e?.event === "labeled" && e.label?.name === label && (!latest || Date.parse(e.created_at) > Date.parse(latest))) {
      latest = e.created_at;
    }
  }
  return latest;
}

export function removeBlock(body, m = DEFAULT) {
  const text = body ?? "";
  const start = text.indexOf(m.start);
  const end = text.indexOf(m.end, start + 1);
  if (start < 0 || end < 0) return text;
  return (text.slice(0, start) + text.slice(end + m.end.length)).replace(/^\s+/, "").trimEnd();
}

export function linkLines({ previewUrl, reportUrl, runUrl }) {
  const lines = [];
  if (previewUrl) lines.push(`🔗 **[Open live preview](${previewUrl})**`);
  if (reportUrl) lines.push(`🖼️ **[Open visual report](${reportUrl})** (base vs pull request vs diff)`);
  lines.push(`📦 Report artifact: [workflow run](${runUrl})`);
  return lines;
}

export function upsertBlock(body, links, m = DEFAULT) {
  const rest = removeBlock(body, m);
  const block = [m.start, "## Preview", "", ...links.flatMap((l) => [l, ""]).slice(0, -1), m.end].join("\n");
  return rest ? `${block}\n\n${rest}` : block;
}

export function commentBody({ summary, headSha, links, label, artifactName, m = DEFAULT }) {
  const status = !summary.hasDiffs
    ? "✅ Visual review clear: no changed or new pages against the base."
    : `⚠️ Visual review needed: ${summary.changed} changed and ${summary.added} new page view(s). Open the report, then add \`${label}\` (no rebuild).`;
  const list = (routes) => (routes.length ? routes.map((r) => `\`${r}\``).join(", ") : "none");
  return [
    m.comment,
    "## Preview",
    "",
    ...links.flatMap((l) => [l, ""]),
    status,
    "",
    `- Commit: \`${headSha}\``,
    `- Changed: ${list(summary.changedRoutes)}`,
    `- New: ${list(summary.newRoutes)}`,
    `- Unchanged: ${summary.unchanged}`,
    `- Required check: **visual-review**. \`${label}\` counts only when it is added after this report; a new commit needs a new review.`,
    `- Artifact: \`${artifactName}\``,
    "",
  ].join("\n");
}

/** Minimal GitHub REST client on fetch. */
export function githubClient({ token, apiUrl = "https://api.github.com", fetchImpl = fetch } = {}) {
  async function request(method, path, body) {
    const url = path.startsWith("http") ? path : `${apiUrl}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && method === "DELETE") return { data: null, res };
    if (!res.ok) throw new Error(`${method} ${path.split("?")[0]} returned ${res.status}`);
    const text = await res.text();
    return { data: text ? JSON.parse(text) : null, res };
  }
  async function paginate(path, key) {
    const out = [];
    let next = path;
    for (let page = 0; next && page < 50; page += 1) {
      const { data, res } = await request("GET", next);
      out.push(...(key ? data[key] : data));
      const link = res.headers.get("link") ?? "";
      next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
    }
    return out;
  }
  return { request, paginate };
}

function out(env, name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value).replace(/[\r\n]+/g, " ")}\n`);
}
function summaryLine(env, text) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function need(env, name) {
  const value = env[name];
  if (!value) {
    console.error(`::error::${name} is not set.`);
    process.exit(2);
  }
  return value;
}

/**
 * The report for the head commit, uploaded by this same caller workflow
 * (another workflow's artifact with the same name never counts). Returns
 * { found, expired }: found is the newest unexpired report (or the one this
 * run uploaded, VISUAL_ARTIFACT_ID). The acceptance is tied to that exact
 * report: a re-run or a reopen makes a new report, which needs a new review.
 */
export async function findReport(env, api, wait = sleep) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const name = need(env, "VISUAL_ARTIFACT_NAME");
  const head = need(env, "VISUAL_HEAD_SHA");
  const runId = need(env, "GITHUB_RUN_ID");
  const runs = new Map();
  const workflowOf = async (id) => {
    if (!runs.has(id)) {
      const { data } = await api.request("GET", `/repos/${repo}/actions/runs/${encodeURIComponent(id)}`);
      runs.set(id, data?.workflow_id ?? null);
    }
    return runs.get(id);
  };
  const workflowId = await workflowOf(runId);
  const tries = env.VISUAL_ARTIFACT_ID ? 6 : Math.max(1, Math.ceil(Number(env.VISUAL_WAIT_SECONDS || 600) / 20));
  let expired = false;
  for (let i = 0; i < tries; i += 1) {
    const listed = await api.paginate(`/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`, "artifacts");
    const ours = [];
    for (const a of matchingArtifacts(listed, name, head)) {
      if (workflowId !== null && (await workflowOf(a.workflow_run.id)) === workflowId) ours.push(a);
    }
    const live = ours.filter((a) => !a.expired);
    expired = live.length === 0 && ours.length > 0;
    const found = env.VISUAL_ARTIFACT_ID ? live.find((a) => String(a.id) === String(env.VISUAL_ARTIFACT_ID)) : live[0];
    if (found) return { found, expired: false };
    if (i + 1 < tries) {
      console.log(`No ${name} report for ${head} yet; waiting.`);
      await wait(env.VISUAL_ARTIFACT_ID ? 5000 : 20000);
    }
  }
  return { found: null, expired };
}

async function labelFacts(env, api) {
  const repo = env.GITHUB_REPOSITORY;
  const pr = Number(env.VISUAL_PR_NUMBER || 0);
  const label = env.VISUAL_ACCEPT_LABEL || "visual-accepted";
  if (!pr) return { labelPresent: false, labelAddedAt: null, label };
  const labels = await api.paginate(`/repos/${repo}/issues/${pr}/labels?per_page=100`);
  const events = await api.paginate(`/repos/${repo}/issues/${pr}/events?per_page=100`);
  return { labelPresent: labels.some((l) => l.name === label), labelAddedAt: latestLabelTime(events, label), label };
}

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The verdict, waiting briefly when the issue events API has not caught up
 * with a label that is already on the pull request (the label run can start
 * before its labeled event is listed). Never passes on a guess: without the
 * event the acceptance does not count.
 */
async function settledVerdict(env, api, wait) {
  const head = need(env, "VISUAL_HEAD_SHA");
  const manifest = readManifest(need(env, "VISUAL_MANIFEST"));
  let facts;
  let verdict;
  for (let i = 0; i < 6; i += 1) {
    facts = await labelFacts(env, api);
    verdict = decide({ manifest, headSha: head, reportCreatedAt: env.VISUAL_REPORT_CREATED_AT, ...facts });
    const lagging = facts.labelPresent && !verdict.pass && verdict.summary?.hasDiffs;
    if (!lagging || i === 5) break;
    console.log(`${facts.label} is on the pull request but no labeled event after the report is listed yet; checking again.`);
    await wait(5000);
  }
  return { facts, verdict };
}

export async function gate(env, api, wait = sleep) {
  const { verdict } = await settledVerdict(env, api, wait);
  out(env, "verdict", verdict.pass ? "pass" : "fail");
  out(env, "accepted", verdict.accepted);
  out(env, "reason", verdict.reason);
  summaryLine(env, `## visual-review\n\n${verdict.pass ? "✅" : "❌"} ${verdict.reason}`);
  return verdict;
}

export async function comment(env, api, wait = sleep) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const pr = Number(need(env, "VISUAL_PR_NUMBER"));
  const head = need(env, "VISUAL_HEAD_SHA");
  const { data: pull } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull.state !== "open") {
    console.log("The pull request is closed; no comment.");
    return "closed";
  }
  if (pull.head?.sha !== head) {
    console.log(`The pull request head moved to ${pull.head?.sha}; that run posts the comment.`);
    return "moved";
  }
  const m = markers(env.VISUAL_REPORT_NAME || undefined);
  const { facts, verdict } = await settledVerdict(env, api, wait);
  if (!verdict.summary) throw new Error(verdict.reason);
  // An acceptance from before this report no longer counts: take the label
  // off so adding it again is the new review.
  // Only when the labeled event is listed and older than the report: an
  // acceptance the events API has not caught up with is never removed.
  const addedBefore = facts.labelAddedAt && Date.parse(facts.labelAddedAt) < Date.parse(env.VISUAL_REPORT_CREATED_AT ?? "");
  if (verdict.summary.hasDiffs && facts.labelPresent && !verdict.accepted && addedBefore) {
    await api.request("DELETE", `/repos/${repo}/issues/${pr}/labels/${encodeURIComponent(facts.label)}`);
  }
  const links = linkLines({ previewUrl: env.VISUAL_PREVIEW_URL, reportUrl: env.VISUAL_REPORT_URL, runUrl: need(env, "VISUAL_RUN_URL") });
  const comments = await api.paginate(`/repos/${repo}/issues/${pr}/comments?per_page=100`);
  for (const c of comments) {
    if (c.user?.type === "Bot" && (c.body ?? "").startsWith(m.comment)) {
      await api.request("DELETE", `/repos/${repo}/issues/comments/${c.id}`);
    }
  }
  const body = commentBody({ summary: verdict.summary, headSha: head, links, label: facts.label, artifactName: env.VISUAL_ARTIFACT_NAME ?? "", m });
  await api.request("POST", `/repos/${repo}/issues/${pr}/comments`, { body });
  // Read the body again just before writing it, so edits made while this job
  // ran are kept.
  const { data: fresh } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
  if (fresh.state !== "open") return "closed";
  await api.request("PATCH", `/repos/${repo}/pulls/${pr}`, { body: upsertBlock(fresh.body, links, m) });
  return "posted";
}

export async function cleanup(env, api) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const pr = Number(need(env, "VISUAL_PR_NUMBER"));
  const m = markers(env.VISUAL_REPORT_NAME || undefined);
  const { data: pull } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
  // Reopened before this job ran (#99): the reopen run owns the comment.
  if (pull.state === "open") {
    console.log("The pull request was reopened; nothing to clean up.");
    return "reopened";
  }
  const comments = await api.paginate(`/repos/${repo}/issues/${pr}/comments?per_page=100`);
  const apiUrl = env.GITHUB_API_URL || "https://api.github.com";
  const graphql = env.GITHUB_GRAPHQL_URL || `${apiUrl.replace(/\/$/, "")}/graphql`;
  for (const c of comments) {
    if (c.user?.type === "Bot" && (c.body ?? "").startsWith(m.comment)) {
      const { data } = await api.request("POST", graphql, {
        query: "mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { minimizedComment { isMinimized } } }",
        variables: { id: c.node_id },
      });
      if (data?.errors?.length) throw new Error("could not hide the preview comment");
    }
  }
  const body = removeBlock(pull.body, m);
  if (body !== (pull.body ?? "")) await api.request("PATCH", `/repos/${repo}/pulls/${pr}`, { body });
  return "cleaned";
}

export async function main(argv = process.argv.slice(2), env = process.env, api = null, wait = sleep) {
  const client = api ?? githubClient({ token: need(env, "GITHUB_TOKEN"), apiUrl: env.GITHUB_API_URL || undefined });
  try {
    switch (argv[0]) {
      case "find-report": {
        const { found, expired } = await findReport(env, client, wait);
        if (!found) {
          console.error(
            expired
              ? `::error::The ${env.VISUAL_ARTIFACT_NAME} report for ${env.VISUAL_HEAD_SHA} has expired. Re-run the capture job (or push), review the new report, then add the label.`
              : `::error::No ${env.VISUAL_ARTIFACT_NAME} report for ${env.VISUAL_HEAD_SHA} from this workflow. The capture job must pass on this commit first.`,
          );
          return 1;
        }
        out(env, "artifact_id", found.id);
        out(env, "run_id", found.workflow_run.id);
        out(env, "created_at", found.created_at);
        console.log(`Report artifact ${found.id} from run ${found.workflow_run.id}, uploaded ${found.created_at}.`);
        return 0;
      }
      case "gate": {
        const verdict = await gate(env, client, wait);
        console.log(verdict.reason);
        if (verdict.pass) return 0;
        if (env.VISUAL_DRY_RUN === "true") {
          console.log("dry_run: the verdict is an output, not a failure.");
          return 0;
        }
        console.error(`::error::${verdict.reason}`);
        return 1;
      }
      case "comment":
        console.log(`comment: ${await comment(env, client, wait)}`);
        return 0;
      case "cleanup":
        console.log(`cleanup: ${await cleanup(env, client)}`);
        return 0;
      default:
        console.error("usage: pages-visual.mjs find-report|gate|comment|cleanup");
        return 2;
    }
  } catch (err) {
    console.error(`::error::pages-visual ${argv[0]}: ${err.message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
