import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkCount, checkPrefixes, envBlocks, parseApplied } from "./pages-env-apply.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const SCRIPT = fileURLToPath(new URL("./pages-env-apply.mjs", import.meta.url));
const fixed = () => "DELIM";

test("empty input means no keys", () => {
  assert.deepEqual(parseApplied(""), {});
  assert.deepEqual(parseApplied(undefined), {});
  assert.deepEqual(parseApplied("{}"), {});
});

test("rejects non-object JSON and non-string values", () => {
  assert.throws(() => parseApplied("not json"), /not valid JSON/);
  assert.throws(() => parseApplied("[]"), /must be a JSON object/);
  assert.throws(() => parseApplied("null"), /must be a JSON object/);
  assert.throws(() => parseApplied('{"PUBLIC_A":1}'), /not a string/);
});

test("writes heredoc blocks for allowed keys", () => {
  const out = envBlocks({ PUBLIC_BFF_URL: "https://bff.example" }, "PUBLIC_", fixed);
  assert.equal(out, "PUBLIC_BFF_URL<<DELIM\nhttps://bff.example\nDELIM\n");
});

test("multi-line values stay inside their block", () => {
  const out = envBlocks({ PUBLIC_X: "a\nEVIL=1" }, "PUBLIC_", fixed);
  assert.equal(out, "PUBLIC_X<<DELIM\na\nEVIL=1\nDELIM\n");
});

test("refuses keys outside the allowed prefixes", () => {
  assert.throws(() => envBlocks({ GHA_X: "1" }, "PUBLIC_"), /Refusing App Configuration key/);
  assert.throws(() => envBlocks({ "PUBLIC_A=B": "1" }, "PUBLIC_"), /Refusing/);
  assert.throws(() => envBlocks({ NODE_OPTIONS: "--require x" }, "PUBLIC_"), /Refusing/);
});

test("blank or non-public prefixes are refused, not defaulted", () => {
  assert.throws(() => checkPrefixes(" "), /no prefix/);
  assert.throws(() => checkPrefixes(" , "), /no prefix/);
  assert.throws(() => checkPrefixes(""), /no prefix/);
  assert.throws(() => checkPrefixes("PUBLIC_,GHA_"), /not PUBLIC_/);
  assert.deepEqual(checkPrefixes("PUBLIC_, NEXT_PUBLIC_"), ["PUBLIC_", "NEXT_PUBLIC_"]);
  assert.throws(() => envBlocks({ GHA_X: "1" }, " "), /no prefix/);
});

test("publicOnly false (pages-build-app-config.yml) allows the caller's prefixes, GHA_ included", () => {
  const block = envBlocks({ GHA_X: "1", PUBLIC_Y: "2" }, "PUBLIC_,NEXT_PUBLIC_,GHA_", () => "D", { publicOnly: false });
  assert.equal(block, "GHA_X<<D\n1\nD\nPUBLIC_Y<<D\n2\nD\n");
  // Still only the listed prefixes, valid names, and never a blank list.
  assert.throws(() => envBlocks({ NODE_OPTIONS: "x" }, "PUBLIC_,GHA_", undefined, { publicOnly: false }), /Refusing/);
  // A blank list means the defaults, as in the config job's read.
  assert.equal(envBlocks({ GHA_X: "1" }, " , ", () => "D", { publicOnly: false }), "GHA_X<<D\n1\nD\n");
  assert.equal(envBlocks({ PUBLIC_X: "1" }, "", () => "D", { publicOnly: false }), "PUBLIC_X<<D\n1\nD\n");
  assert.throws(() => envBlocks({ GHA_X: "1" }, "GHA_;x", undefined, { publicOnly: false }), /Invalid/);
  // The default stays public-only.
  assert.throws(() => envBlocks({ GHA_X: "1" }, "PUBLIC_,GHA_"), /not PUBLIC_/);
});

test("CLI with APP_CONFIG_PUBLIC_ONLY=false writes GHA_ keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  execFileSync(process.execPath, [SCRIPT], {
    env: { GITHUB_ENV: envFile, APP_CONFIG_ENABLED: "true", APP_CONFIG_COUNT: "1", APP_CONFIG_APPLIED: '{"GHA_NODE":"24"}', APP_CONFIG_KEY_PREFIXES: "PUBLIC_,GHA_", APP_CONFIG_PUBLIC_ONLY: "false" },
  });
  assert.match(readFileSync(envFile, "utf8"), /^GHA_NODE<<APPCONFIG_[0-9a-f]{32}\n24\n/);
});

test("key count must match when App Configuration is on", () => {
  checkCount("true", { PUBLIC_A: "1" }, "1");
  checkCount("true", {}, "0");
  assert.throws(() => checkCount("true", {}, "2"), /dropped/);
  assert.throws(() => checkCount("true", {}, ""), /no key count/);
  checkCount("false", {}, "");
  assert.throws(() => checkCount("false", { PUBLIC_A: "1" }, ""), /app_config is false/);
});

test("CLI appends to GITHUB_ENV", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  execFileSync(process.execPath, [SCRIPT], {
    env: {
      GITHUB_ENV: envFile,
      APP_CONFIG_ENABLED: "true",
      APP_CONFIG_COUNT: "1",
      APP_CONFIG_APPLIED: '{"PUBLIC_APP_ENV":"prod"}',
      APP_CONFIG_KEY_PREFIXES: "PUBLIC_",
    },
  });
  assert.match(readFileSync(envFile, "utf8"), /^PUBLIC_APP_ENV<<APPCONFIG_[0-9a-f]{32}\nprod\nAPPCONFIG_[0-9a-f]{32}\n$/);
});

test("CLI fails when the applied output was dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  assert.throws(() =>
    execFileSync(process.execPath, [SCRIPT], {
      env: { GITHUB_ENV: envFile, APP_CONFIG_ENABLED: "true", APP_CONFIG_COUNT: "3", APP_CONFIG_APPLIED: "", APP_CONFIG_KEY_PREFIXES: "PUBLIC_" },
      stdio: "pipe",
    }),
  );
  assert.equal(readFileSync(envFile, "utf8"), "");
});

test("CLI with app_config false writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  execFileSync(process.execPath, [SCRIPT], {
    env: { GITHUB_ENV: envFile, APP_CONFIG_ENABLED: "false", APP_CONFIG_APPLIED: "", APP_CONFIG_COUNT: "", APP_CONFIG_KEY_PREFIXES: "PUBLIC_" },
  });
  assert.equal(readFileSync(envFile, "utf8"), "");
});

test("CLI fails on a refused key and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-env-"));
  const envFile = join(dir, "env");
  writeFileSync(envFile, "");
  assert.throws(() =>
    execFileSync(process.execPath, [SCRIPT], {
      env: {
        GITHUB_ENV: envFile,
        APP_CONFIG_ENABLED: "true",
        APP_CONFIG_COUNT: "2",
        APP_CONFIG_APPLIED: '{"PUBLIC_OK":"1","LD_PRELOAD":"/x"}',
        APP_CONFIG_KEY_PREFIXES: "PUBLIC_",
      },
      stdio: "pipe",
    }),
  );
  assert.equal(readFileSync(envFile, "utf8"), "");
});

// .github#311: a thrown error is one encoded ::error:: line, not Node's raw
// report. An unwritable GITHUB_ENV path puts raw text in the message.
test("CLI prints a thrown error as one encoded ::error:: line", () => {
  const BAD = "x\r\n::stop-commands::y%";
  const r = spawnSync(process.execPath, [SCRIPT], {
    env: {
      GITHUB_ENV: join(tmpdir(), `no-such-dir-${BAD}`, "env"),
      APP_CONFIG_ENABLED: "true",
      APP_CONFIG_COUNT: "1",
      APP_CONFIG_APPLIED: '{"PUBLIC_OK":"1"}',
      APP_CONFIG_KEY_PREFIXES: "PUBLIC_",
    },
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  const log = r.stdout + r.stderr;
  assert.deepEqual(runnerCommands(log), ["error"], log);
  assert.match(r.stderr, /^::error::pages-env-apply: ENOENT[^\r\n]*x%0D%0A::stop-commands::y%25/, log);
  assert.doesNotMatch(log, /\n\s+at /, "no stack");
});
