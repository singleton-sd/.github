#!/usr/bin/env node
/**
 * Helpers for .github/workflows/pages-visual.yml (.github#127): find the
 * visual report for a pull request head, decide the visual-review gate, keep
 * the sticky visual review comment and the pull request body block, and clean them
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
import { errorText, escapeData, printable } from "./workflow-command.mjs";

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
  // preview_url is retired (.github#277); kept for @v1 callers that pass it.
  if (previewUrl) lines.push(`🔗 **[Open the page](${previewUrl})**`);
  if (reportUrl) lines.push(`🖼️ **[Open visual report](${reportUrl})** (base vs pull request vs diff)`);
  lines.push(`📦 Report artifact: [workflow run](${runUrl})`);
  return lines;
}

export function upsertBlock(body, links, m = DEFAULT) {
  const rest = removeBlock(body, m);
  const block = [m.start, "## Visual review", "", ...links.flatMap((l) => [l, ""]).slice(0, -1), m.end].join("\n");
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
    "## Visual review",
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

/**
 * Minimal GitHub REST client on fetch. A network error, a 5xx or a rate
 * limit is retried up to `retries` times (.github#185): after 1s and 3s, or,
 * for a rate limit, after GitHub's retry-after or x-ratelimit-reset (60s
 * when it gives neither). A rate-limit wait over `maxWaitMs`, or one that
 * would take the client's rate-limit waits past `maxTotalWaitMs` in all,
 * fails at once and says so, so a job cannot sleep into its timeout. A POST
 * is retried only after a rate limit (GitHub created nothing), or when the
 * caller marks it idempotent (`{ idempotent: true }`): a comment must not be
 * posted twice.
 * Errors carry `status`, `rateLimited` and `network`; the response body is
 * only matched for "rate limit", never logged.
 */
export function githubClient({
  token,
  apiUrl = "https://api.github.com",
  fetchImpl = fetch,
  retries = 2,
  maxWaitMs = 60_000,
  maxTotalWaitMs = 90_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  const backoff = [1000, 3000];
  let rateWaited = 0;
  async function request(method, path, body, { idempotent = method !== "POST" } = {}) {
    const url = path.startsWith("http") ? path : `${apiUrl}${path}`;
    const what = `${method} ${path.split("?")[0]}`;
    for (let attempt = 0; ; attempt += 1) {
      const tries = attempt > 0 ? ` after ${attempt + 1} tries` : "";
      const left = attempt < retries;
      let res;
      let text = null;
      try {
        res = await fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        // A connection reset while the body streams is a network error too.
        if (res.ok) text = await res.text();
      } catch (cause) {
        if (idempotent && left) {
          console.log(printable(`${what}: network error; retrying.`));
          await sleep(backoff[attempt] ?? 3000);
          continue;
        }
        const err = new Error(`${what} failed: network error (${String(cause?.code ?? cause?.cause?.code ?? cause?.name ?? "unknown").replace(/[^A-Za-z0-9_]/g, "")})${tries}`);
        err.network = true;
        throw err;
      }
      if (res.status === 404 && method === "DELETE") return { data: null, res };
      if (res.ok) return { data: text ? JSON.parse(text) : null, res };
      // A primary or secondary rate limit: 429, or 403 with the limit
      // headers or message.
      const remaining = res.headers.get("x-ratelimit-remaining");
      const after = res.headers.get("retry-after");
      const limited =
        res.status === 429 ||
        (res.status === 403 &&
          (remaining === "0" || after != null || /rate limit/i.test(await res.text().catch(() => ""))));
      const err = new Error(`${what} returned ${res.status}${tries}`);
      err.status = res.status;
      err.rateLimited = limited;
      if (!limited && res.status < 500) throw err;
      if (!left || (!limited && !idempotent)) throw err;
      let ms = backoff[attempt] ?? 3000;
      if (limited) {
        const reset = Number(res.headers.get("x-ratelimit-reset"));
        if (after != null && Number.isFinite(Number(after))) ms = Number(after) * 1000;
        else if (remaining === "0" && Number.isFinite(reset) && reset > 0) ms = Math.max(0, reset * 1000 - now());
        else ms = 60_000;
        if (ms > maxWaitMs) {
          err.message = `${what} returned ${res.status}: rate limited, and GitHub asks to wait ${Math.ceil(ms / 1000)}s, over the ${Math.round(maxWaitMs / 1000)}s cap`;
          throw err;
        }
        if (rateWaited + ms > maxTotalWaitMs) {
          err.message = `${what} returned ${res.status}: rate limited, and this job already waited ${Math.ceil(rateWaited / 1000)}s for rate limits (cap ${Math.round(maxTotalWaitMs / 1000)}s in all)`;
          throw err;
        }
        rateWaited += ms;
      }
      console.log(printable(`${what} returned ${res.status}${limited ? " (rate limit)" : ""}; retrying in ${Math.ceil(ms / 1000)}s.`));
      await sleep(ms);
    }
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
/**
 * Text for one markdown line of the job summary, shown as written: line
 * breaks become spaces and every ASCII punctuation character is
 * backslash-escaped (CommonMark allows that for all of them), so a head,
 * label or base status cannot add a link, image, HTML, emphasis or a bare
 * URL that GitHub links (.github#388). GitHub (cmark-gfm) still links an
 * escaped e-mail address, so a word joiner (U+2060, invisible) follows @.
 */
export const summaryText = (text) =>
  String(text)
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .replace(/[!-/:-@[-`{-~]/g, (ch) => (ch === "@" ? "\\@\u2060" : `\\${ch}`));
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
      console.log(printable(`No ${name} report for ${head} yet; waiting.`));
      await wait(5000);
    }
  }
  return { found: null, expired, ownMissing: Boolean(env.VISUAL_ARTIFACT_ID) && !ownListed };
}

/**
 * A run with no live report (expired after 14 days, then no longer listed,
 * or deleted) keeps the last visual-review verdict for the head commit, unless it was
 * started by capture (it uploads its own report) or by adding or removing
 * the accept label (acceptance is always decided against a live report,
 * #95). So a label event for another label cannot turn a passing gate red.
 */
export function keepsLastVerdict(env) {
  // dry_run gates always finish as success, so their conclusion is no verdict.
  if (env.VISUAL_ARTIFACT_ID || env.VISUAL_DRY_RUN === "true") return false;
  const label = env.VISUAL_ACCEPT_LABEL || "visual-accepted";
  const labelEvent = env.VISUAL_EVENT_ACTION === "labeled" || env.VISUAL_EVENT_ACTION === "unlabeled";
  return !(labelEvent && env.VISUAL_EVENT_LABEL === label);
}

/**
 * The last visual-review verdict for the head commit: the conclusion of the
 * most recently completed job with this job's name, in another
 * pull_request run of the same caller workflow, from the same head
 * repository, for this pull request only (a run linked to no or several
 * pull requests never counts, so a fork, or a second pull request with the
 * same head, cannot lend its verdict). The gate jobs of one pull request
 * run one at a time, so that is the verdict now on the pull request.
 * Anything but success, or no such job, fails. A merged pull request
 * passes instead (.github#156, below).
 */
export async function lastVerdict(env, api) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const head = need(env, "VISUAL_HEAD_SHA");
  const runId = String(need(env, "GITHUB_RUN_ID"));
  const pr = Number(env.VISUAL_PR_NUMBER || 0);
  const expired = `No live report for ${head} (expired or no longer listed)`;
  if (env.VISUAL_DRY_RUN === "true") {
    return { pass: false, accepted: false, reason: `${expired}; dry_run keeps no verdict. Re-run the capture job (or push).` };
  }
  // A merged pull request's commit is already in the base, so with no live
  // report its visual-review passes and says why (.github#156): on its
  // closed event, or a later label event. Otherwise it turned red once the
  // report expired: GitHub empties pull_requests on its runs, so no earlier
  // verdict matched. Read from the pull request itself, unless the event
  // already says merged (.github#190, below). A
  // closed, unmerged pull request, or an older head, goes through the lookup
  // below as before (and fails if it finds no verdict): a pass on such a
  // commit could stand in for a review that never happened. Not while
  // another open pull request has the same head commit: this check is on
  // that commit too and must not pass for it.
  // If these reads still hit a network error, a 5xx or a rate limit after
  // githubClient's retries, the lookup below decides, as before #156
  // (.github#185); any other error still fails the gate.
  // An event that says the pull request is merged is trusted without the
  // read (.github#190), so a failed or stale read cannot turn it red: GitHub
  // writes the payload, a merge cannot be undone, the head of a merged pull
  // request no longer moves, VISUAL_HEAD_SHA comes from the same payload,
  // and a re-run replays it, so an event from before the merge says
  // merged: false and is decided by the read as before. The same-head check
  // still needs its own read.
  if (pr) {
    const describe = (err) => (err.network ? "a network error" : err.rateLimited ? "a rate limit" : `HTTP ${Number(err.status)}`);
    let mergedHead = env.VISUAL_EVENT_MERGED === "true";
    if (mergedHead) {
      console.log(printable(`The event says pull request #${pr} is merged at ${head}.`));
    } else {
      try {
        const { data: pull } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
        // Only for the merged head: a re-run for an older commit keeps its verdict.
        mergedHead = pull?.state === "closed" && pull?.merged === true && pull?.head?.sha === head;
      } catch (err) {
        if (!transient(err)) throw err;
        console.log(
          `Could not read whether pull request #${pr} is merged (${describe(err)}, after retries); the last-verdict lookup decides. ` +
            "On a merged pull request it finds no earlier verdict (its runs list no pull request), so the gate fails: re-run this job.",
        );
      }
    }
    if (mergedHead) {
      try {
        const open = await api.paginate(`/repos/${repo}/pulls?state=open&per_page=100`);
        const shared = open.find((p) => Number(p?.number) !== pr && p?.head?.sha === head);
        if (!shared) {
          return { pass: true, accepted: false, merged: true, reason: `${expired}; the pull request is merged, so this check blocks nothing.` };
        }
        console.log(`Open pull request #${Number(shared.number)} has the same head; keeping the last verdict.`);
      } catch (err) {
        if (!transient(err)) throw err;
        console.log(
          `Could not list open pull requests with the same head (${describe(err)}, after retries); the last-verdict lookup decides. ` +
            "On a merged pull request it finds no earlier verdict (its runs list no pull request), so the gate fails: re-run this job.",
        );
      }
    }
  }
  const job = await ownJob(env, api, repo, runId);
  const { data: own } = await api.request("GET", `/repos/${repo}/actions/runs/${encodeURIComponent(runId)}`);
  if (!pr || !job?.name || own?.workflow_id == null || own?.head_repository?.id == null) {
    return { pass: false, accepted: false, reason: `${expired}, and this job cannot be matched to an earlier verdict. Re-run the capture job (or push).` };
  }
  const listed = await api.paginate(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(own.workflow_id)}/runs?head_sha=${encodeURIComponent(head)}&per_page=100`,
    "workflow_runs",
  );
  // The capture job of the same caller job: while one runs for this head,
  // its own visual-review decides, not an older verdict.
  const captureName = job?.name?.replace(/visual-review$/, "capture");
  let last = null;
  let capturing = false;
  for (const r of listed) {
    if (String(r?.id) === runId || r?.head_sha !== head || r?.head_repository?.id !== own.head_repository.id) continue;
    const prs = Array.isArray(r.pull_requests) ? r.pull_requests : [];
    if (r.event !== "pull_request" || prs.length !== 1 || Number(prs[0]?.number) !== pr) continue;
    const jobs = await api.paginate(`/repos/${repo}/actions/runs/${encodeURIComponent(r.id)}/jobs?filter=latest&per_page=100`, "jobs");
    for (const j of jobs) {
      if (j?.name === captureName && j.status !== "completed") capturing = true;
      if (j?.name !== job.name || j.status !== "completed" || !Number.isFinite(Date.parse(j.completed_at ?? ""))) continue;
      if (!last || Date.parse(j.completed_at) > Date.parse(last.completed_at)) last = { ...j, run: r.id };
    }
  }
  if (capturing) {
    return { pass: false, accepted: false, reason: `${expired}, and capture is running for it; that run's visual-review decides.` };
  }
  if (!last) {
    return { pass: false, accepted: false, reason: `${expired}, and no earlier visual-review verdict for it was found. Re-run the capture job (or push).` };
  }
  const run = String(last.run).replace(/[^0-9]/g, "");
  if (last.conclusion === "success") {
    return { pass: true, accepted: false, kept: true, reason: `${expired}; kept the last visual-review verdict for it (passed in run ${run}).` };
  }
  return { pass: false, accepted: false, kept: true, reason: `${expired}; kept the last visual-review verdict for it (did not pass in run ${run}). Re-run the capture job (or push), review the new report, then add the label.` };
}

/** A network error, 5xx or rate limit from githubClient: worth falling back on, not a setup error. */
export function transient(err) {
  return Boolean(err?.network) || Boolean(err?.rateLimited) || (Number.isInteger(err?.status) && err.status >= 500 && err.status <= 599);
}

/**
 * This job, by job.check_run_id (VISUAL_JOB_ID), or else the in-progress job
 * of this run attempt on this runner (a runner runs one job at a time).
 */
async function ownJob(env, api, repo, runId) {
  if (env.VISUAL_JOB_ID) {
    const { data } = await api.request("GET", `/repos/${repo}/actions/jobs/${encodeURIComponent(env.VISUAL_JOB_ID)}`);
    return data;
  }
  if (!env.RUNNER_NAME) return null;
  const attempt = encodeURIComponent(env.GITHUB_RUN_ATTEMPT || "1");
  const jobs = await api.paginate(`/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/attempts/${attempt}/jobs?per_page=100`, "jobs");
  const mine = jobs.filter((j) => j?.runner_name === env.RUNNER_NAME && j.status === "in_progress");
  return mine.length === 1 ? mine[0] : null;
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
    console.log(printable(`Label ${facts.label} is on the pull request but no labeled event after the report is listed yet; checking again.`));
    await wait(5000);
  }
  return { facts, verdict };
}

export async function gate(env, api, wait = sleep) {
  const verdict = env.VISUAL_KEEP_LAST === "true" ? await lastVerdict(env, api) : (await settledVerdict(env, api, wait)).verdict;
  out(env, "verdict", verdict.pass ? "pass" : "fail");
  out(env, "accepted", verdict.accepted);
  out(env, "reason", verdict.reason);
  const from = env.VISUAL_REPORT_RUN_ID ? ` (report from run ${String(env.VISUAL_REPORT_RUN_ID).replace(/[^0-9]/g, "")})` : "";
  summaryLine(env, `## visual-review\n\n${verdict.pass ? "✅" : "❌"} ${summaryText(verdict.reason)}${summaryText(from)}`);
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
    console.log(printable(`The pull request head moved to ${pull.head?.sha}; that run posts the comment.`));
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
      }, { idempotent: true });
      if (data?.errors?.length) throw new Error("could not hide the visual review comment");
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
        // Expired, or no longer listed once expired (or deleted): the same case.
        if (!found && keepsLastVerdict(env)) {
          out(env, "keep_last", "true");
          console.log(printable(`No live ${env.VISUAL_ARTIFACT_NAME} report for ${env.VISUAL_HEAD_SHA} (expired or no longer listed); the gate keeps the last verdict.`));
          return 0;
        }
        if (!found) {
          console.error(
            ownMissing
              ? `::error::This run's ${escapeData(env.VISUAL_ARTIFACT_NAME)} upload is not listed by the artifacts API. Re-run the whole workflow run.`
              : expired
              ? `::error::The ${escapeData(env.VISUAL_ARTIFACT_NAME)} report for ${escapeData(env.VISUAL_HEAD_SHA)} has expired. Re-run the capture job (or push), review the new report, then add the label.`
              : `::error::No ${escapeData(env.VISUAL_ARTIFACT_NAME)} report for ${escapeData(env.VISUAL_HEAD_SHA)} from this workflow. The capture job must pass on this commit first.`,
          );
          return 1;
        }
        out(env, "artifact_id", found.id);
        out(env, "run_id", found.workflow_run.id);
        out(env, "created_at", reportTime(found));
        console.log(printable(`Report artifact ${found.id} from run ${found.workflow_run.id}, finished ${reportTime(found)}.`));
        return 0;
      }
      case "gate": {
        const verdict = await gate(env, client, wait);
        // A fixed lead word: the reason can start with the caller's label.
        console.log(`Verdict: ${printable(verdict.reason)}`);
        if (verdict.pass) return 0;
        if (env.VISUAL_DRY_RUN === "true") {
          console.log("dry_run: the verdict is an output, not a failure.");
          return 0;
        }
        console.error(`::error::${escapeData(verdict.reason)}`);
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
    console.error(`::error::pages-visual ${escapeData(argv[0])}: ${escapeData(errorText(err))}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
