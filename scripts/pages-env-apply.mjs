/**
 * Write the App Configuration values that a config job read (its `applied`
 * JSON output; pages-build-app.yml and pages-build-app-config.yml) into
 * GITHUB_ENV for the build job.
 *
 * The build job never holds id-token: write, so install and build code
 * cannot mint an Azure token; it only gets these public values. Every key is
 * checked again here against the allowed prefixes, because the JSON crosses
 * a job boundary.
 *
 * Env: APP_CONFIG_ENABLED ("true"/"false"), APP_CONFIG_APPLIED (JSON object),
 * APP_CONFIG_COUNT (the config job's key count), APP_CONFIG_KEY_PREFIXES,
 * APP_CONFIG_PUBLIC_ONLY ("false" allows any well-formed prefix; used by
 * pages-build-app-config.yml, .github#140), GITHUB_ENV.
 *
 * GitHub drops a job output that looks like a secret and caps its size, so
 * with App Configuration on, the number of keys must match the count the
 * config job reported: a dropped output fails instead of building silently
 * with no values.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { githubEnvBlock, parsePrefixes } from "./app-config-apply.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

export function parseApplied(raw) {
  const text = raw == null ? "" : String(raw).trim();
  if (text === "") {
    return {};
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error("App Configuration values are not valid JSON.", { cause: err });
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("App Configuration values must be a JSON object.");
  }
  for (const [key, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      throw new Error(`App Configuration value for ${JSON.stringify(key)} is not a string.`);
    }
  }
  return value;
}

export function checkPrefixes(rawPrefixes) {
  // parsePrefixes falls back to its defaults (GHA_ included) on a blank list.
  const text = rawPrefixes == null ? "" : String(rawPrefixes);
  if (!text.split(",").some((part) => part.trim() !== "")) {
    throw new Error("APP_CONFIG_KEY_PREFIXES has no prefix.");
  }
  const prefixes = parsePrefixes(text);
  for (const prefix of prefixes) {
    if (!/^([A-Z][A-Z0-9_]*_)?PUBLIC_$/.test(prefix)) {
      throw new Error(`Prefix ${JSON.stringify(prefix)} is not PUBLIC_ or <NAME>_PUBLIC_.`);
    }
  }
  return prefixes;
}

/**
 * The prefixes the config job read with: parsePrefixes, which turns a blank
 * list into its defaults (PUBLIC_,NEXT_PUBLIC_,GHA_), exactly as
 * actions/app-config-read does, so both jobs agree.
 */
export function anyPrefixes(rawPrefixes) {
  const text = rawPrefixes == null ? "" : String(rawPrefixes);
  return parsePrefixes(text.split(",").some((part) => part.trim() !== "") ? text : "");
}

export function checkCount(enabled, applied, rawCount) {
  if (String(enabled) !== "true") {
    if (Object.keys(applied).length > 0) {
      throw new Error("App Configuration values arrived while app_config is false.");
    }
    return;
  }
  const count = String(rawCount ?? "").trim();
  if (!/^[0-9]+$/.test(count)) {
    throw new Error("The config job reported no key count; its outputs were dropped.");
  }
  const got = Object.keys(applied).length;
  if (got !== Number(count)) {
    throw new Error(
      `The config job read ${count} key(s) but ${got} arrived; GitHub dropped the applied output (it may look like a secret or be too large).`,
    );
  }
}

/**
 * publicOnly (the default, pages-build-app.yml) allows only PUBLIC_ or
 * <NAME>_PUBLIC_ prefixes. pages-build-app-config.yml passes false: it has
 * always exported every prefix its caller lists (GHA_ by default), so the
 * list is only checked to be well formed, and a blank one means the
 * defaults, as in the config job's read.
 */
export function envBlocks(applied, rawPrefixes, createDelimiter, { publicOnly = true } = {}) {
  const prefixes = publicOnly ? checkPrefixes(rawPrefixes) : anyPrefixes(rawPrefixes);
  return Object.entries(applied)
    .map(([key, value]) => githubEnvBlock(key, value, prefixes, createDelimiter))
    .join("");
}

const isCli =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

// .github#311: a thrown error is one encoded ::error:: line, not Node's
// raw report (message, cause and stack).
if (isCli) {
  try {
    const envPath = process.env.GITHUB_ENV;
    if (!envPath) {
      throw new Error("GITHUB_ENV is not set.");
    }
    const applied = parseApplied(process.env.APP_CONFIG_APPLIED);
    checkCount(process.env.APP_CONFIG_ENABLED, applied, process.env.APP_CONFIG_COUNT);
    const publicOnly = process.env.APP_CONFIG_PUBLIC_ONLY !== "false";
    const blocks = envBlocks(applied, process.env.APP_CONFIG_KEY_PREFIXES, undefined, { publicOnly });
    if (blocks) {
      appendFileSync(envPath, blocks);
    }
    const keys = Object.keys(applied);
    console.log(printable(`pages-env-apply: ${keys.length} key(s)${keys.length ? `: ${keys.join(", ")}` : ""}`));
  } catch (err) {
    console.error(`::error::${escapeData(`pages-env-apply: ${errorText(err)}`)}`);
    process.exit(1);
  }
}
