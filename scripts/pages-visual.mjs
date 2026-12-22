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
import { dirname, join } from "node:path";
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
export const BASE_STATUS_FILE = "pages-visual-base.txt";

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
    return { error: `the report is for ${String(manifest.headSha ?? "no commit").replace(/[^0-9A-Za-z ]/g, "?").slice(0, 40)}, not the head ${headSha}` };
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
 * The gate. reportCreatedAt is when the report being read was finished
 * (the artifact's updated_at, or created_at if later); the label must be
 * added strictly after it.
 * labelAddedAt is the latest time the accept label was added (null if never).
 */
export function decide({ manifest, headSha, labelPresent, labelAddedAt, reportCreatedAt, baseStatus = "built", label = "visual-accepted" }) {
  const read = readSummary(manifest, headSha);
  if (read.error) return { pass: false, accepted: false, reason: `Visual review cannot pass: ${read.error}.` };
  // With no base built (none yet, it failed, or unknown) nothing was
  // compared, so the report always needs review, whatever it says.
  const summary = baseStatus === "built" ? read : { ...read, hasDiffs: true };
  if (!summary.hasDiffs) return { pass: true, accepted: false, summary, reason: "No changed or new pages against the base." };
  const reportTime = Date.parse(reportCreatedAt ?? "");
  const labelTime = Date.parse(labelAddedAt ?? "");
  if (labelPresent && Number.isFinite(reportTime) && Number.isFinite(labelTime) && labelTime > reportTime) {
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
  if (baseStatus !== "built") {
    return { pass: false, accepted: false, summary, reason: `Changed or new pages need review: the base was not built (${baseStatus}), so nothing was compared. Open the report, then add ${label} (no rebuild).` };
  }
  return { pass: false, accepted: false, summary, reason: `Changed or new pages need review. Open the report, then add ${label} (no rebuild).` };
}

/** Artifacts with this name for this head commit, newest first. */
export function matchingArtifacts(artifacts, name, headSha) {
  return artifacts
    .filter((a) => a && a.name === name && a.workflow_run?.head_sha === headSha)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** When the report could first be seen: the later of created_at and updated_at. */
export function reportTime(artifact) {
  const times = [artifact?.created_at, artifact?.updated_at].filter((t) => Number.isFinite(Date.parse(t ?? "")));
  return times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

/** The newest unexpired artifact with this name for this head commit. */
export function pickArtifact(artifacts, name, headSha) {
  return matchingArtifacts(artifacts, name, headSha).find((a) => !a.expired) ?? null;
}

/** The latest time the label was added, from the issue events. */
export function latestLabelTime(events, label, kind = "labeled") {
  let latest = null;
  for (const e of events) {
    if (e?.event === kind && e.label?.name === label && (!latest || Date.parse(e.created_at) > Date.parse(latest))) {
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

export function commentBody({ summary, headSha, links, label, artifactName, baseStatus = "built", m = DEFAULT }) {
  const baseNote =
    baseStatus === "failed"
      ? "⚠️ **The base did not build, so nothing was compared**: every page counts as new. Re-run capture if that was a passing failure."
      : baseStatus === "missing"
        ? "ℹ️ The base has no site yet, so every page counts as new."
        : null;
  const status = !summary.hasDiffs
    ? "✅ Visual review clear: no changed or new pages against the base."
    : `⚠️ Visual review needed: ${summary.changed} changed and ${summary.added} new page view(s). Open the report, then add \`${label}\` (no rebuild).`;
  const list = (routes) => (routes.length ? routes.map((r) => `\`${r}\``).join(", ") : "none");
  return [
    m.comment,
    "## Preview",
    "",
    ...(baseNote ? [baseNote, ""] : []),
    ...links.flatMap((l) => [l, ""]),
    status,
    "",
    `- Commit: \`${headSha}\``,
    `- Changed: ${list(summary.changedRoutes)}`,
    `- New: ${list(summary.newRoutes)}`,
    `- Unchanged: ${summary.unchanged}`,
    `- Required check: **visual-review**. \`${label}\` counts only when it is added after this report; a new commit needs a new review (if the label is already on, remove it and add it again).`,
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
 * { found, expired }: found is the newest unexpired report, once this
 * run's own upload (VISUAL_ARTIFACT_ID) is listed. The acceptance is tied
 * to that exact
 * report: a re-run or a reopen makes a new report, which needs a new review.
 */
export async function findReport(env, api, wait = sleep) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const name = need(env, "VISUAL_ARTIFACT_NAME");
  const head = need(env, "VISUAL_HEAD_SHA");
  const runId = need(env, "GITHUB_RUN_ID");
  const runs = new Map();
  // Same caller workflow and head repository as this run: a fork that
  // pushes the same commits and uploads an artifact with this name never
  // counts.
  const runKey = async (id) => {
    if (!runs.has(id)) {
      const { data } = await api.request("GET", `/repos/${repo}/actions/runs/${encodeURIComponent(id)}`);
      // No head repository (deleted fork): matches nothing.
      const key = data?.workflow_id == null || data?.head_repository?.id == null ? null : `${data.workflow_id}|${data.head_repository.id}`;
      runs.set(id, key);
    }
    return runs.get(id);
  };
  const ownKey = await runKey(runId);
  const tries = env.VISUAL_ARTIFACT_ID ? 6 : Math.max(1, Math.ceil(Number(env.VISUAL_WAIT_SECONDS ?? 30) / 5) + 1);
  let expired = false;
  let ownListed = false;
  for (let i = 0; i < tries; i += 1) {
    const listed = await api.paginate(`/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`, "artifacts");
    const ours = [];
    for (const a of matchingArtifacts(listed, name, head)) {
      if (ownKey !== null && (await runKey(a.workflow_run.id)) === ownKey) ours.push(a);
    }
    const live = ours.filter((a) => !a.expired);
    expired = live.length === 0 && ours.length > 0;
    // Always the newest report for the head. With VISUAL_ARTIFACT_ID (this
    // run's upload), a re-run of an older run's gate still reads the newest.
    // This run's own upload must be listed (live or expired) first, so an
    // older report is never read in its place.
    const own = ours.find((a) => String(a.id) === String(env.VISUAL_ARTIFACT_ID));
    ownListed = Boolean(own);
    const ready = !env.VISUAL_ARTIFACT_ID || ownListed;
    // Never a report older than this run's own, even if its own expired.
    const found = ready ? live.find((a) => !own || Date.parse(a.created_at) >= Date.parse(own.created_at)) ?? null : null;
    if (found) return { found, expired: false };
    if (i + 1 < tries) {
      console.log(`No ${name} report for ${head} yet; waiting.`);
      await wait(5000);
    }
  }
  return { found: null, expired, ownMissing: Boolean(env.VISUAL_ARTIFACT_ID) && !ownListed };
}

async function labelFacts(env, api) {
  const repo = env.GITHUB_REPOSITORY;
  const pr = Number(env.VISUAL_PR_NUMBER || 0);
  const label = env.VISUAL_ACCEPT_LABEL || "visual-accepted";
  if (!pr) return { labelPresent: false, labelAddedAt: null, removedSince: false, label };
  const labels = await api.paginate(`/repos/${repo}/issues/${pr}/labels?per_page=100`);
  const events = await api.paginate(`/repos/${repo}/issues/${pr}/events?per_page=100`);
  const labelAddedAt = latestLabelTime(events, label);
  const removedAt = latestLabelTime(events, label, "unlabeled");
  // Removed after its last listed add, yet on the pull request: the add
  // that put it back is not listed yet.
  const removedSince = Boolean(removedAt && (!labelAddedAt || Date.parse(removedAt) >= Date.parse(labelAddedAt)));
  return { labelPresent: labels.some((l) => l.name === label), labelAddedAt, removedSince, label };
}

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** built, missing or failed, written by the workflow next to the report; unknown if absent. */
export function readBaseStatus(manifestPath) {
  try {
    const value = readFileSync(join(dirname(manifestPath), BASE_STATUS_FILE), "utf8").trim();
    return ["built", "missing", "failed"].includes(value) ? value : "unknown";
  } catch {
    return "unknown";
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
  const manifestPath = need(env, "VISUAL_MANIFEST");
  const manifest = readManifest(manifestPath);
  const baseStatus = readBaseStatus(manifestPath);
  // Started by a label change (any label): a remove and re-add of the
  // accept label may be in flight and not listed yet.
  const startedByLabel = env.VISUAL_EVENT_ACTION === "labeled" || env.VISUAL_EVENT_ACTION === "unlabeled";
  let facts;
  let verdict;
  for (let i = 0; ; i += 1) {
    facts = await labelFacts(env, api);
    verdict = decide({ manifest, headSha: head, reportCreatedAt: env.VISUAL_REPORT_CREATED_AT, baseStatus, ...facts });
    if (!(facts.labelPresent && !verdict.pass && verdict.summary?.hasDiffs)) break;
    // The label is on but its listed add does not count. Its adding event
    // may not be listed yet: wait up to 25 s when that is likely (none
    // listed, removed since its last listed add, or this run was started by
    // adding it), and re-read twice (10 s) for a label that looks stale, in
    // case a remove and re-add is not listed yet either.
    const likely = !facts.labelAddedAt || facts.removedSince || startedByLabel;
    if (i >= (likely ? 5 : 2)) break;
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
  const from = env.VISUAL_REPORT_RUN_ID ? ` (report from run ${String(env.VISUAL_REPORT_RUN_ID).replace(/[^0-9]/g, "")})` : "";
  summaryLine(env, `## visual-review\n\n${verdict.pass ? "✅" : "❌"} ${verdict.reason}${from}`);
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
  // A stale label is left in place, never removed: the events API can lag,
  // so removing it could drop an acceptance just given. The comment and the
  // gate say to remove and add it again.
  // The run that uploaded the report read here (the newest for the head).
  const runUrl = env.VISUAL_REPORT_RUN_ID
    ? `${env.GITHUB_SERVER_URL || "https://github.com"}/${repo}/actions/runs/${encodeURIComponent(env.VISUAL_REPORT_RUN_ID)}`
    : need(env, "VISUAL_RUN_URL");
  const links = linkLines({ previewUrl: env.VISUAL_PREVIEW_URL, reportUrl: env.VISUAL_REPORT_URL, runUrl });
  const comments = await api.paginate(`/repos/${repo}/issues/${pr}/comments?per_page=100`);
  for (const c of comments) {
    if (c.user?.type === "Bot" && (c.body ?? "").startsWith(m.comment)) {
      await api.request("DELETE", `/repos/${repo}/issues/comments/${c.id}`);
    }
  }
  const body = commentBody({ summary: verdict.summary, headSha: head, links, label: facts.label, artifactName: env.VISUAL_ARTIFACT_NAME ?? "", baseStatus: readBaseStatus(need(env, "VISUAL_MANIFEST")), m });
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
        const { found, expired, ownMissing } = await findReport(env, client, wait);
        if (!found) {
          console.error(
            ownMissing
              ? `::error::This run's ${env.VISUAL_ARTIFACT_NAME} upload is not listed by the artifacts API. Re-run the whole workflow run.`
              : expired
              ? `::error::The ${env.VISUAL_ARTIFACT_NAME} report for ${env.VISUAL_HEAD_SHA} has expired. Re-run the capture job (or push), review the new report, then add the label.`
              : `::error::No ${env.VISUAL_ARTIFACT_NAME} report for ${env.VISUAL_HEAD_SHA} from this workflow. The capture job must pass on this commit first.`,
          );
          return 1;
        }
        out(env, "artifact_id", found.id);
        out(env, "run_id", found.workflow_run.id);
        out(env, "created_at", reportTime(found));
        console.log(`Report artifact ${found.id} from run ${found.workflow_run.id}, finished ${reportTime(found)}.`);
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
