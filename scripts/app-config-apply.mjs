/**
 * Apply `az appconfig kv list` JSON from stdin.
 *
 * Unlabeled values are written first, then label `pipeline` (ADR-021),
 * then items whose label matches APP_CONFIG_LABEL (repo wins). Selected
 * keys go to GITHUB_ENV. Every selected read is logged to the job summary
 * and stdout (allowed because these are non-secret public prefixes).
 *
 * Fails if any selected item is a Key Vault reference, does not start
 * with an allowed prefix, or is not a valid environment variable name.
 *
 * App prefix read (.github#82, ADR-031 Amendment 1), only when
 * APP_CONFIG_APP_PREFIX is set ("<product>" or "<product>,<repo-or-service>"):
 * unlabeled "<prefix>:<NAME>" keys, the prefix stripped, the later prefix
 * winning. Names outside the key prefixes are skipped, never printed: an
 * app prefix also holds non-public settings and Key Vault references
 * (ADR-031 §5). A selected name that is a Key Vault reference still fails.
 * Without APP_CONFIG_APP_PREFIX the label read above runs unchanged.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { escapeData, printable } from "./workflow-command.mjs";

const KEY_VAULT_CONTENT_TYPE =
  "application/vnd.microsoft.appconfig.keyvaultref+json";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GITHUB_ENV_DELIMITER_ATTEMPTS = 8;
/** Default prefixes include ADR-021 pipeline bootstrap keys (`GHA_`). */
const DEFAULT_PREFIXES = "PUBLIC_,NEXT_PUBLIC_,GHA_";
/** Reserved build-store label for org-wide GHA_* defaults (ADR-021). */
export const PIPELINE_LABEL = "pipeline";

export function parsePrefixes(raw) {
  const source = raw == null || String(raw).trim() === ""
    ? DEFAULT_PREFIXES
    : String(raw);
  const prefixes = [];
  for (const part of source.split(",")) {
    const prefix = part.trim();
    if (prefix === "") {
      continue;
    }
    if (!ENV_NAME.test(prefix)) {
      throw new Error(
        `Invalid App Configuration key prefix ${JSON.stringify(prefix)}.`,
      );
    }
    prefixes.push(prefix);
  }
  if (prefixes.length === 0) {
    throw new Error("APP_CONFIG_KEY_PREFIXES is empty.");
  }
  return prefixes;
}

export function keyStartsWithAllowedPrefix(key, prefixes) {
  return prefixes.some((prefix) => key.startsWith(prefix));
}

export function assertAllowedEnvKey(key, prefixes) {
  if (!ENV_NAME.test(key) || !keyStartsWithAllowedPrefix(key, prefixes)) {
    throw new Error(
      `Refusing App Configuration key ${JSON.stringify(key)} because it is not a valid environment variable name with an allowed prefix.`,
    );
  }
}

export function createGithubEnvDelimiter() {
  return `APPCONFIG_${randomBytes(16).toString("hex")}`;
}

export function contentTypeOf(item) {
  return String(item?.contentType ?? item?.content_type ?? "");
}

export function isKeyVaultReference(item) {
  return contentTypeOf(item).includes("vnd.microsoft.appconfig.keyvaultref");
}

export function itemKey(item) {
  return String(item?.key ?? "");
}

export function itemLabel(item) {
  const raw = item?.label;
  if (raw === null || raw === undefined || raw === "") {
    return "";
  }
  return String(raw);
}

export function itemValue(item) {
  return item?.value == null ? "" : String(item.value);
}

export function isSelectedLabel(label, repoLabel) {
  return label === "" || label === PIPELINE_LABEL || label === repoLabel;
}

export function applyAppConfigKv(items, options = {}) {
  const prefixes = parsePrefixes(options.prefixes);
  const repoLabel = String(options.label ?? "");
  const applied = [];
  const audit = [];

  if (!Array.isArray(items)) {
    throw new Error("App Configuration list must be a JSON array.");
  }

  const selected = [];
  for (const item of items) {
    const key = itemKey(item);
    const label = itemLabel(item);
    if (!isSelectedLabel(label, repoLabel)) {
      continue;
    }
    if (isKeyVaultReference(item)) {
      throw new Error(
        `Refusing Key Vault reference for ${key || "(missing key)"} (content type ${KEY_VAULT_CONTENT_TYPE}).`,
      );
    }
    assertAllowedEnvKey(key, prefixes);
    selected.push(item);
    audit.push({
      key,
      label: label || "(none)",
      value: itemValue(item),
      etag: String(item?.etag ?? item?.eTag ?? ""),
      lastModified: String(item?.lastModified ?? item?.last_modified ?? ""),
    });
  }

  // Override axis (ADR-021): unlabeled → pipeline → repository label.
  const unlabeled = selected.filter((item) => itemLabel(item) === "");
  const pipeline = selected.filter((item) => itemLabel(item) === PIPELINE_LABEL);
  const repoLabeled = selected.filter((item) => {
    const label = itemLabel(item);
    return label !== "" && label !== PIPELINE_LABEL;
  });
  const byKey = new Map();
  for (const item of [...unlabeled, ...pipeline, ...repoLabeled]) {
    byKey.set(itemKey(item), itemValue(item));
  }
  for (const [key, value] of byKey) {
    applied.push({ key, value });
  }

  return { applied, audit };
}

const APP_PREFIX = /^[a-z][a-z0-9-]*$/;

/** "<product>" or "<product>,<repo-or-service>" (commas or newlines). */
export function parseAppPrefixes(raw) {
  const prefixes = [];
  for (const part of String(raw ?? "").split(/[,\n]/)) {
    const prefix = part.trim();
    if (prefix === "") {
      continue;
    }
    if (!APP_PREFIX.test(prefix)) {
      throw new Error(
        `Invalid app prefix ${JSON.stringify(prefix)}: lowercase letters, digits and '-', starting with a letter, without the ':'.`,
      );
    }
    if (prefixes.includes(prefix)) {
      throw new Error(`App prefix ${JSON.stringify(prefix)} is listed twice.`);
    }
    prefixes.push(prefix);
  }
  if (prefixes.length > 2) {
    throw new Error(
      "APP_CONFIG_APP_PREFIX takes at most two prefixes: <product>,<repo-or-service>.",
    );
  }
  return prefixes;
}

export function applyAppPrefixedKv(items, options = {}) {
  const prefixes = parsePrefixes(options.prefixes);
  const appPrefixes = parseAppPrefixes(options.appPrefix);
  if (appPrefixes.length === 0) {
    throw new Error("APP_CONFIG_APP_PREFIX is empty.");
  }
  if (!Array.isArray(items)) {
    throw new Error("App Configuration list must be a JSON array.");
  }
  const audit = [];
  const levels = appPrefixes.map(() => []);
  let skipped = 0;
  const matched = appPrefixes.map(() => 0);
  for (const item of items) {
    const key = itemKey(item);
    // Unlabeled only: labels are variants (ADR-031 §4), not read yet. A
    // snapshot may hold other labels or prefixes; they are skipped.
    const level = appPrefixes.findIndex((prefix) => key.startsWith(`${prefix}:`));
    if (level === -1 || itemLabel(item) !== "") {
      skipped += 1;
      continue;
    }
    matched[level] += 1;
    const name = key.slice(appPrefixes[level].length + 1);
    if (!keyStartsWithAllowedPrefix(name, prefixes)) {
      skipped += 1;
      continue;
    }
    if (isKeyVaultReference(item)) {
      throw new Error(
        `Refusing Key Vault reference for ${key} (content type ${KEY_VAULT_CONTENT_TYPE}).`,
      );
    }
    assertAllowedEnvKey(name, prefixes);
    levels[level].push({ name, value: itemValue(item) });
    audit.push({
      key,
      label: "(none)",
      value: itemValue(item),
      etag: String(item?.etag ?? item?.eTag ?? ""),
      lastModified: String(item?.lastModified ?? item?.last_modified ?? ""),
    });
  }
  // At least one app prefix must hold keys: a typo, or the wrong snapshot,
  // would otherwise build with no settings. One empty prefix of two only
  // warns: existing keys stay under the product prefix (ADR-031
  // Amendment 1), and a new service may have keys under its own only.
  const source = options.snapshot ? `snapshot ${JSON.stringify(String(options.snapshot))}` : "the store";
  if (matched.every((count) => count === 0)) {
    throw new Error(
      `No unlabeled key under ${appPrefixes.map((prefix) => `${prefix}:`).join(" or ")} in ${source} (${skipped} other key(s)). Check app_prefix${options.snapshot ? " and the snapshot name" : ""}.`,
    );
  }
  const warnings = appPrefixes
    .filter((prefix, i) => matched[i] === 0)
    .map((prefix) => `No unlabeled key under ${prefix}: in ${source}; check app_prefix for a typo. Only ${appPrefixes.filter((p, i) => matched[i] > 0).map((p) => `${p}:`).join(" and ")} values apply.`);
  // ADR-031 Amendment 1: <product> first, then <repo-or-service> wins.
  const byKey = new Map();
  for (const level of levels) {
    for (const { name, value } of level) {
      byKey.set(name, value);
    }
  }
  const applied = [...byKey].map(([key, value]) => ({ key, value }));
  return { applied, audit, skipped, appPrefixes, warnings };
}

export function appPrefixSummaryMarkdown(audit, options = {}) {
  const store = options.store || "ssd-global-appcs-build-prod-ae";
  const appPrefixes = options.appPrefixes ?? [];
  const source = options.snapshot
    ? `snapshot \`${options.snapshot}\``
    : "live keys";
  const order = appPrefixes.map((prefix) => `\`${prefix}:\``).join(", then ");
  const rows = audit
    .map(
      (row) =>
        `| \`${row.key}\` | \`${row.label}\` | \`${displayTableValue(row.value)}\` | \`${row.etag}\` | \`${row.lastModified}\` |`,
    )
    .join("\n");
  return [
    "## Azure App Configuration audit",
    "",
    `Store: \`${store}\`, ${source}. Unlabeled keys under ${order}; a later prefix wins and prefixes are stripped (ADR-031).`,
    "",
    "| Key | Label | Value | ETag | Last modified |",
    "| --- | --- | --- | --- | --- |",
    rows || "| — | — | — | — | — |",
    "",
  ].join("\n");
}

export function githubEnvBlock(
  key,
  value,
  prefixes,
  createDelimiter = createGithubEnvDelimiter,
) {
  assertAllowedEnvKey(key, prefixes);
  const text = String(value);
  for (let attempt = 0; attempt < GITHUB_ENV_DELIMITER_ATTEMPTS; attempt += 1) {
    const delimiter = createDelimiter();
    if (!text.includes(delimiter)) {
      return `${key}<<${delimiter}\n${text}\n${delimiter}\n`;
    }
  }
  throw new Error(
    `Unable to choose a GITHUB_ENV delimiter that is absent from ${key}.`,
  );
}

function displayTableValue(value) {
  return String(value)
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", "\\n")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`");
}

export function auditSummaryMarkdown(audit, options = {}) {
  const store = options.store || "ssd-global-appcs-build-prod-ae";
  const label = options.label || "(repo)";
  const rows = audit
    .map(
      (row) =>
        `| \`${row.key}\` | \`${row.label}\` | \`${displayTableValue(row.value)}\` | \`${row.etag}\` | \`${row.lastModified}\` |`,
    )
    .join("\n");
  return [
    "## Azure App Configuration audit",
    "",
    `Store: \`${store}\`. Unlabeled values apply first, then \`${PIPELINE_LABEL}\`, then \`${label}\` (repo wins).`,
    "",
    "| Key | Label | Value | ETag | Last modified |",
    "| --- | --- | --- | --- | --- |",
    rows || "| — | — | — | — | — |",
    "",
  ].join("\n");
}

function githubOutputBlock(name, value, createDelimiter = createGithubEnvDelimiter) {
  const text = String(value);
  for (let attempt = 0; attempt < GITHUB_ENV_DELIMITER_ATTEMPTS; attempt += 1) {
    const delimiter = createDelimiter();
    if (!text.includes(delimiter)) {
      return `${name}<<${delimiter}\n${text}\n${delimiter}\n`;
    }
  }
  throw new Error(
    `Unable to choose a GITHUB_OUTPUT delimiter that is absent from ${name}.`,
  );
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(chunks.join("")));
    process.stdin.on("error", reject);
  });
}

const isCli =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
  const raw = await readStdin();
  if (!raw.trim()) {
    throw new Error(
      "App Configuration list was empty. az appconfig kv list produced no JSON.",
    );
  }
  let items;
  try {
    items = JSON.parse(raw);
  } catch (err) {
    throw new Error("App Configuration JSON was not parseable.", {
      cause: err,
    });
  }
  const prefixes = parsePrefixes(process.env.APP_CONFIG_KEY_PREFIXES);
  const label = String(process.env.APP_CONFIG_LABEL ?? "");
  const store = String(process.env.APP_CONFIG_STORE ?? "ssd-global-appcs-build-prod-ae");
  const appPrefixMode = String(process.env.APP_CONFIG_APP_PREFIX ?? "").replace(/[\s,]/g, "") !== "";
  let applied;
  let audit;
  let summary;
  let skipped = 0;
  if (appPrefixMode) {
    const snapshot = String(process.env.APP_CONFIG_SNAPSHOT ?? "");
    const result = applyAppPrefixedKv(items, {
      prefixes: process.env.APP_CONFIG_KEY_PREFIXES,
      appPrefix: process.env.APP_CONFIG_APP_PREFIX,
      snapshot,
    });
    ({ applied, audit, skipped } = result);
    for (const warning of result.warnings) {
      console.log(`::warning::${escapeData(warning)}`);
    }
    summary = appPrefixSummaryMarkdown(audit, { store, snapshot, appPrefixes: result.appPrefixes });
  } else {
    ({ applied, audit } = applyAppConfigKv(items, { prefixes: process.env.APP_CONFIG_KEY_PREFIXES, label }));
    summary = auditSummaryMarkdown(audit, { store, label: label || "(repo)" });
  }
  const envPath = process.env.GITHUB_ENV;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const outputPath = process.env.GITHUB_OUTPUT;
  if (envPath) {
    for (const { key, value } of applied) {
      appendFileSync(envPath, githubEnvBlock(key, value, prefixes));
    }
  }
  if (summaryPath) {
    appendFileSync(summaryPath, `${summary}\n`);
  }
  if (outputPath) {
    const appliedObject = Object.fromEntries(applied.map((row) => [row.key, row.value]));
    appendFileSync(outputPath, `count=${applied.length}\n`);
    appendFileSync(outputPath, githubOutputBlock("applied", JSON.stringify(appliedObject)));
  }
  for (const row of audit) {
    // Values from the store may hold newlines: printable (.github#246).
    console.log(
      printable(`appconfig key=${row.key} label=${row.label} value=${row.value} etag=${row.etag} lastModified=${row.lastModified}`),
    );
  }
  if (appPrefixMode) {
    console.log(`appconfig skipped ${skipped} key(s): labelled, under another prefix, or not a key_prefixes name`);
  }
  console.log(`appconfig applied ${applied.length} key(s)`);
}
