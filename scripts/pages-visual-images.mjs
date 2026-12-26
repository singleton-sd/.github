#!/usr/bin/env node
/**
 * Helpers for .github/workflows/pages-visual-images.yml (.github#273): put
 * the desktop and mobile screenshots of the visual report on the pull
 * request, and remove them when it closes.
 *
 * The report was made by pull request code, so it is untrusted data: only
 * regular PNG files inside the report folder are stored, under names made
 * here, with a limit on their size and number, and page addresses are made
 * safe for markdown. Runs next to a `contents: write` token, so Node's
 * standard library and this repository's scripts only.
 *
 * The images are one commit with no parent, on refs/visual/<report>/pr-<n>:
 * not a branch, so clones, branch lists and push workflows never see it.
 *
 * Usage (env driven, see pages-visual-images.yml):
 *   node scripts/pages-visual-images.mjs post | cleanup
 * Exit 0 done or nothing to do, 1 bad report or API error, 2 usage error.
 */
import { appendFileSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { githubClient, readBaseStatus, readSummary, safeRoute } from "./pages-visual.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

/** The two screenshots shown for each page, and their width in the comment. */
const COLUMNS = [
  { viewport: "desktop", title: "Desktop", width: 560 },
  { viewport: "mobile", title: "Mobile", width: 200 },
];
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** A small PNG can hold a huge picture, which every reader's browser would decode. */
const MAX_WIDTH = 4000;
const MAX_HEIGHT = 20_000;
const MAX_TOTAL_PIXELS = 400_000_000;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_NAMED = 50;
/** GitHub refuses a comment over 65536 characters. */
const MAX_COMMENT = 65_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const marker = (reportName) =>
  `<!-- singleton-pages-visual-images:${reportName}:comment -->`;
export const imagesRef = (reportName, pr) => `visual/${reportName}/pr-${pr}`;

/** The bytes of a PNG inside the report folder, or null with the reason. */
export function readPng(reportDir, file) {
  const refuse = (reason) => ({ data: null, reason });
  if (typeof file !== "string" || !file || file.includes("\0")) return refuse("no file");
  try {
    const root = realpathSync(reportDir);
    const path = join(root, file);
    if (!lstatSync(path).isFile()) return refuse("not a regular file");
    if (!realpathSync(path).startsWith(root + sep)) return refuse("outside the report");
    if (lstatSync(path).size > MAX_FILE_BYTES) return refuse("too large");
    const data = readFileSync(path);
    const isPng = data.length >= 24 && data.subarray(0, 8).equals(PNG_SIGNATURE) && data.subarray(12, 16).toString("latin1") === "IHDR";
    if (!isPng) return refuse("not a PNG");
    const [width, height] = [data.readUInt32BE(16), data.readUInt32BE(20)];
    if (width > MAX_WIDTH || height > MAX_HEIGHT) return refuse("too many pixels");
    return { data, pixels: width * height, reason: null };
  } catch {
    return refuse("not readable");
  }
}

/** Changed screenshots that have no column, such as an open menu. */
const others = (changed) =>
  changed
    .map(({ viewport }) => String(viewport ?? "").replace(/[^A-Za-z0-9 ,._-]/g, "?").slice(0, 40))
    .filter((name) => !COLUMNS.some(({ viewport }) => viewport === name))
    .slice(0, 5)
    .map((name) => `\`${name}\``);

/**
 * The pages to show: each page with a new, changed or removed screenshot, in
 * the order of the report, at most maxPages. A page with only removed ones is
 * gone. A page always gets both columns,
 * also when only one of its screenshots changed.
 */
export function selectPages({ manifest, reportDir, maxPages, maxBytes = MAX_TOTAL_BYTES }) {
  if (!Array.isArray(manifest?.routes)) throw new Error("the report's manifest.json has no routes list");
  const byRoute = new Map();
  for (const shot of manifest.routes) {
    if (!shot || typeof shot !== "object" || typeof shot.route !== "string") continue;
    if (!byRoute.has(shot.route)) byRoute.set(shot.route, []);
    byRoute.get(shot.route).push(shot);
  }
  const pages = [];
  const left = [];
  const removed = [];
  let total = 0;
  let totalPixels = 0;
  for (const [route, shots] of byRoute) {
    const changed = shots.filter(({ status }) => ["changed", "new", "removed"].includes(status));
    if (!changed.length) continue;
    if (shots.every(({ status }) => status === "removed")) {
      removed.push(safeRoute(route));
      continue;
    }
    if (pages.length >= maxPages) {
      left.push(safeRoute(route));
      continue;
    }
    const number = pages.length + 1;
    const images = COLUMNS.map(({ viewport }) => {
      const shot = shots.find((entry) => entry.viewport === viewport);
      if (!shot) return { viewport, reason: "no screenshot" };
      const { data, pixels, reason } = readPng(reportDir, shot.prFile);
      if (!data) return { viewport, reason };
      if (total + data.length > maxBytes || totalPixels + pixels > MAX_TOTAL_PIXELS) return { viewport, reason: "the images are too large together" };
      total += data.length;
      totalPixels += pixels;
      return { viewport, name: `${number}-${viewport}.png`, data };
    });
    pages.push({ route: safeRoute(route), isNew: changed.every(({ status }) => status === "new"), images, others: others(changed) });
  }
  return { pages, left, removed };
}

const named = (routes) => {
  const shown = routes.slice(0, MAX_NAMED).map((route) => `\`${route}\``).join(", ");
  return routes.length > MAX_NAMED ? `${shown} and ${routes.length - MAX_NAMED} more` : shown;
};

/** The comment. imageUrl(name) is the address of a stored image. */
export function commentBody({ reportName, headSha, baseStatus, pages, left, removed, runUrl, imageUrl }) {
  const cell = ({ name, viewport, reason }, page) => {
    if (!name) return `Not shown: ${reason}`;
    const { width, title } = COLUMNS.find((column) => column.viewport === viewport);
    const url = imageUrl(name);
    // safeRoute leaves no quote or angle bracket, so it cannot end the attribute.
    return `<a href="${url}"><img src="${url}" width="${width}" alt="${title} screenshot of ${page.route}"></a>`;
  };
  const blocks = pages.flatMap((page, index) => [
    `<details${index < 3 ? " open" : ""}>`,
    `<summary><code>${page.route.replace(/&/g, "&amp;")}</code>: ${page.isNew ? "new" : "changed"}</summary>`,
    "",
    `| ${COLUMNS.map(({ title }) => title).join(" | ")} |`,
    `| ${COLUMNS.map(() => "---").join(" | ")} |`,
    `| ${page.images.map((image) => cell(image, page)).join(" | ")} |`,
    "",
    ...(page.others.length ? [`Also ${page.isNew ? "new" : "changed"}, only in the report: ${page.others.join(", ")}`, ""] : []),
    "</details>",
    "",
  ]);
  return [
    marker(reportName),
    "## Screenshots",
    "",
    ...(baseStatus === "failed" ? ["The base did not build, so nothing was compared and every page counts as new.", ""] : []),
    ...(blocks.length ? blocks : ["No changed or new pages.", ""]),
    ...(left.length ? [`Also changed, not shown here: ${named(left)}`, ""] : []),
    ...(removed.length ? [`Removed: ${named(removed)}`, ""] : []),
    `Commit \`${headSha}\`. Before, after and difference of every page: the report artifact of the [workflow run](${runUrl}).`,
    "",
  ].join("\n");
}

function need(env, name) {
  if (!env[name]) throw new Error(`${name} is not set`);
  return env[name];
}

/** Values that go into a ref, an address or markdown: checked, never escaped. */
export function settings(env) {
  const repo = need(env, "GITHUB_REPOSITORY");
  const reportName = need(env, "VISUAL_REPORT_NAME");
  const pr = Number(env.VISUAL_PR_NUMBER || 0);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("GITHUB_REPOSITORY is not owner/name");
  // Stricter than the artifact name: a ref part may not hold "..", or end in "." or ".lock".
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(reportName) || /\.\.|\.$|\.lock$/.test(reportName)) {
    throw new Error("report_name may only contain letters, digits, '.', '_' and '-' (at most 61), starting with a letter or digit, without '..' and not ending in '.' or '.lock'");
  }
  if (!Number.isSafeInteger(pr) || pr < 0) throw new Error("VISUAL_PR_NUMBER is not a number");
  return { repo, reportName, pr, server: env.GITHUB_SERVER_URL || "https://github.com" };
}

const isMissing = (error) => error?.status === 404 || error?.status === 422;

/** One commit with the images and no parent; the ref moves to it. */
async function store(api, { repo, reportName, pr }, images) {
  const base = `/repos/${repo}/git`;
  const again = { idempotent: true };
  const tree = [];
  for (const { name, data } of images) {
    const { data: blob } = await api.request("POST", `${base}/blobs`, { content: data.toString("base64"), encoding: "base64" }, again);
    tree.push({ path: name, mode: "100644", type: "blob", sha: blob.sha });
  }
  const { data: root } = await api.request("POST", `${base}/trees`, { tree }, again);
  const { data: commit } = await api.request("POST", `${base}/commits`, { message: `Screenshots of pull request ${pr}`, tree: root.sha, parents: [] }, again);
  const ref = imagesRef(reportName, pr);
  try {
    await api.request("PATCH", `${base}/refs/${ref}`, { sha: commit.sha, force: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
    await api.request("POST", `${base}/refs`, { ref: `refs/${ref}`, sha: commit.sha });
  }
  return commit.sha;
}

async function removeRef(api, { repo, reportName, pr }) {
  try {
    await api.request("DELETE", `/repos/${repo}/git/refs/${imagesRef(reportName, pr)}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function ownComment(api, { repo, reportName, pr }) {
  const comments = await api.paginate(`/repos/${repo}/issues/${pr}/comments?per_page=100`);
  return comments.find(({ user, body }) => user?.type === "Bot" && (body ?? "").startsWith(marker(reportName)));
}

export async function post(env, api) {
  const where = settings(env);
  const { repo, reportName, pr, server } = where;
  const headSha = need(env, "VISUAL_HEAD_SHA");
  const reportDir = need(env, "VISUAL_REPORT_DIR");
  const maxPages = Number(env.VISUAL_MAX_PAGES || 10);
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 30) throw new Error("max_pages must be a whole number from 1 to 30");
  const manifest = JSON.parse(readFileSync(join(reportDir, "manifest.json"), "utf8"));
  const summary = readSummary(manifest, headSha);
  if (summary.error) throw new Error(summary.error);
  const selected = selectPages({ manifest, reportDir, maxPages });
  if (summary.hasDiffs && !selected.pages.length && !selected.removed.length) {
    throw new Error("the report's summary says pages changed, but its routes list none");
  }
  const body = (commit) =>
    commentBody({
      reportName,
      headSha,
      baseStatus: readBaseStatus(join(reportDir, "manifest.json")),
      ...selected,
      runUrl: `${server}/${repo}/actions/runs/${need(env, "GITHUB_RUN_ID")}`,
      imageUrl: (name) => `${server}/${repo}/blob/${commit}/${name}?raw=true`,
    });
  // Before anything is stored, with a stand-in of the length of a commit.
  while (selected.pages.length && body(headSha).length > MAX_COMMENT) selected.left.unshift(selected.pages.pop().route);
  const images = selected.pages.flatMap((page) => page.images.filter(({ name }) => name));
  for (const page of selected.pages) {
    for (const { viewport, reason } of page.images) {
      if (reason) console.log(`::warning::${escapeData(`No ${viewport} screenshot of ${page.route}: ${reason}.`)}`);
    }
  }
  if (env.VISUAL_DRY_RUN === "true") {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${body("dry-run")}\n`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `images=${images.length}\n`);
    return `dry_run: ${images.length} images of ${selected.pages.length} pages, nothing stored`;
  }
  if (!pr) throw new Error("VISUAL_PR_NUMBER is not set");
  const { data: pull } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull.state !== "open") return "the pull request is closed; nothing stored";
  if (pull.head?.sha !== headSha) return "the pull request has a newer commit; its run posts the screenshots";
  let commit = null;
  if (images.length) commit = await store(api, where, images);
  const comment = await ownComment(api, where);
  if (comment) await api.request("PATCH", `/repos/${repo}/issues/comments/${comment.id}`, { body: body(commit) });
  else await api.request("POST", `/repos/${repo}/issues/${pr}/comments`, { body: body(commit) });
  // Last, so the comment never points at images that are gone.
  if (!commit) await removeRef(api, where);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `images=${images.length}\n`);
  return `posted ${images.length} images of ${selected.pages.length} pages`;
}

export async function cleanup(env, api) {
  const where = settings(env);
  const { repo, reportName, pr } = where;
  if (!pr) throw new Error("VISUAL_PR_NUMBER is not set");
  const { data: pull } = await api.request("GET", `/repos/${repo}/pulls/${pr}`);
  if (pull.state === "open") return "the pull request was reopened; nothing removed";
  try {
    const comment = await ownComment(api, where);
    if (comment) {
      const body = `${marker(reportName)}\n## Screenshots\n\nThe images were removed when the pull request closed. The report artifact of its last run is kept for 14 days.\n`;
      await api.request("PATCH", `/repos/${repo}/issues/comments/${comment.id}`, { body });
    }
  } finally {
    // Also when the comment fails: nothing else removes the images.
    await removeRef(api, where);
  }
  return "removed";
}

export async function main(argv = process.argv.slice(2), env = process.env, api = null) {
  const commands = { post, cleanup };
  const command = Object.hasOwn(commands, argv[0] ?? "") ? commands[argv[0]] : null;
  if (!command) {
    console.error("usage: pages-visual-images.mjs post|cleanup");
    return 2;
  }
  try {
    const client = api ?? githubClient({ token: need(env, "GITHUB_TOKEN"), apiUrl: env.GITHUB_API_URL || undefined });
    console.log(`Screenshots: ${printable(await command(env, client))}.`);
    return 0;
  } catch (error) {
    console.error(`::error::pages-visual-images ${escapeData(argv[0])}: ${escapeData(errorText(error))}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
