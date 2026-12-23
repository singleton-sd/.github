import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyAppConfigKv,
  applyAppPrefixedKv,
  appPrefixSummaryMarkdown,
  auditSummaryMarkdown,
  parseAppPrefixes,
  githubEnvBlock,
  isKeyVaultReference,
} from "./app-config-apply.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "app-config-apply.mjs");
const FIXTURES = join(ROOT, "tests", "fixtures", "app-config");
const PREFIXES = "PUBLIC_,NEXT_PUBLIC_,GHA_";
const KV_LEAK = "kv-should-not-appear";

function loadFixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

function runCli(fixtureName, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-config-apply-"));
  const envPath = join(dir, "env");
  const summaryPath = join(dir, "summary");
  const outputPath = join(dir, "output");
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    input: readFileSync(join(FIXTURES, fixtureName), "utf8"),
    env: {
      ...process.env,
      APP_CONFIG_KEY_PREFIXES: PREFIXES,
      APP_CONFIG_LABEL: "leasemate-marketing",
      GITHUB_ENV: envPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_OUTPUT: outputPath,
      ...extraEnv,
    },
  });
  return {
    result,
    envPath,
    summaryPath,
    outputPath,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

test("unlabeled only applies the unlabeled value", () => {
  const { applied, audit } = applyAppConfigKv(loadFixture("unlabeled.json"), {
    prefixes: PREFIXES,
    label: "leasemate-marketing",
  });
  assert.deepEqual(applied, [{ key: "PUBLIC_SITE_NAME", value: "LeaseMate" }]);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].label, "(none)");
});

test("unlabeled plus repo-label override: label wins", () => {
  const { applied, audit } = applyAppConfigKv(
    loadFixture("unlabeled-and-override.json"),
    { prefixes: PREFIXES, label: "leasemate-marketing" },
  );
  const byKey = Object.fromEntries(applied.map((row) => [row.key, row.value]));
  assert.equal(byKey.PUBLIC_LEAD_INTAKE_ENABLED, "true");
  assert.equal(byKey.PUBLIC_SITE_NAME, "LeaseMate");
  assert.equal(Object.hasOwn(byKey, "PUBLIC_OTHER_REPO"), false);
  assert.ok(audit.some((row) => row.key === "PUBLIC_LEAD_INTAKE_ENABLED" && row.label === "(none)"));
  assert.ok(
    audit.some(
      (row) => row.key === "PUBLIC_LEAD_INTAKE_ENABLED" && row.label === "leasemate-marketing",
    ),
  );
});

test("NEXT_PUBLIC_* key is applied", () => {
  const { applied } = applyAppConfigKv(loadFixture("next-public.json"), {
    prefixes: PREFIXES,
    label: "leasemate-marketing",
  });
  assert.deepEqual(applied, [
    { key: "NEXT_PUBLIC_APP_URL", value: "https://leasemate.example.test" },
  ]);
});

test("pipeline label overrides unlabeled; repo label wins; GHA_ applied", () => {
  const { applied, audit } = applyAppConfigKv(
    loadFixture("pipeline-and-gha.json"),
    { prefixes: PREFIXES, label: "leasemate-marketing" },
  );
  const byKey = Object.fromEntries(applied.map((row) => [row.key, row.value]));
  assert.equal(byKey.GHA_PAGES_BASE_URL, "https://leasemate.singletonsd.com");
  assert.equal(byKey.GHA_USECASE, "U1");
  assert.equal(Object.hasOwn(byKey, "PUBLIC_OTHER_REPO"), false);
  assert.ok(
    audit.some(
      (row) =>
        row.key === "GHA_PAGES_BASE_URL" && row.label === "pipeline",
    ),
  );
  assert.ok(
    audit.some(
      (row) =>
        row.key === "GHA_PAGES_BASE_URL" &&
        row.label === "leasemate-marketing",
    ),
  );
});

test("pipeline wins over unlabeled when repo has no override", () => {
  const { applied } = applyAppConfigKv(loadFixture("pipeline-and-gha.json"), {
    prefixes: PREFIXES,
    label: "repo-without-overrides",
  });
  const byKey = Object.fromEntries(applied.map((row) => [row.key, row.value]));
  assert.equal(byKey.GHA_PAGES_BASE_URL, "https://pipeline.example.test");
  assert.equal(byKey.GHA_USECASE, "U1");
});

test("Key Vault reference fails and never prints its value", () => {
  const items = loadFixture("keyvault-ref.json");
  assert.equal(isKeyVaultReference(items[0]), true);
  assert.throws(
    () => applyAppConfigKv(items, { prefixes: PREFIXES, label: "leasemate-marketing" }),
    /Key Vault reference for PUBLIC_SECRET_THING/,
  );
  const ran = runCli("keyvault-ref.json");
  assert.notEqual(ran.result.status, 0);
  const combined = `${ran.stdout}\n${ran.stderr}`;
  assert.match(combined, /Key Vault reference/);
  assert.doesNotMatch(combined, new RegExp(KV_LEAK));
  assert.doesNotMatch(combined, /leaked/);
});

test("bad key name is rejected", () => {
  assert.throws(
    () =>
      applyAppConfigKv(loadFixture("bad-key.json"), {
        prefixes: PREFIXES,
        label: "leasemate-marketing",
      }),
    /PUBLIC_BAD-NAME/,
  );
  const ran = runCli("bad-key.json");
  assert.notEqual(ran.result.status, 0);
  assert.match(`${ran.stdout}\n${ran.stderr}`, /PUBLIC_BAD-NAME/);
});

test("wrong prefix is rejected", () => {
  assert.throws(
    () =>
      applyAppConfigKv(loadFixture("wrong-prefix.json"), {
        prefixes: PREFIXES,
        label: "leasemate-marketing",
      }),
    /SECRET_VALUE/,
  );
});

test("multi-line value uses a GITHUB_ENV heredoc", () => {
  const { applied } = applyAppConfigKv(loadFixture("multiline.json"), {
    prefixes: PREFIXES,
    label: "leasemate-marketing",
  });
  assert.equal(applied[0].value, "line one\nline two");
  const block = githubEnvBlock(
    "PUBLIC_FOOTER",
    "line one\nline two",
    parsePrefixesForTest(),
    () => "APPCONFIG_fixeddelim",
  );
  assert.equal(block, "PUBLIC_FOOTER<<APPCONFIG_fixeddelim\nline one\nline two\nAPPCONFIG_fixeddelim\n");

  const ran = runCli("multiline.json");
  assert.equal(ran.result.status, 0, ran.stderr);
  const env = readFileSync(ran.envPath, "utf8");
  assert.match(env, /^PUBLIC_FOOTER<</m);
  assert.match(env, /line one\nline two\n/);
});

test("CLI writes env, summary, outputs, and audit log", () => {
  const ran = runCli("happy-path.json");
  assert.equal(ran.result.status, 0, ran.stderr);
  const env = readFileSync(ran.envPath, "utf8");
  assert.match(env, /PUBLIC_LEAD_INTAKE_ENABLED<</);
  assert.match(env, /true/);
  assert.match(env, /NEXT_PUBLIC_APP_URL<</);
  const summary = readFileSync(ran.summaryPath, "utf8");
  assert.match(summary, /Azure App Configuration audit/);
  assert.match(summary, /leasemate-marketing/);
  const output = readFileSync(ran.outputPath, "utf8");
  assert.match(output, /^count=4$/m);
  assert.match(output, /^applied<</m);
  assert.match(ran.stdout, /appconfig applied 4 key\(s\)/);
  assert.match(ran.stdout, /label=leasemate-marketing value=true/);
});

test("audit markdown uses (none) for unlabeled rows", () => {
  const md = auditSummaryMarkdown(
    [
      {
        key: "PUBLIC_SITE_NAME",
        label: "(none)",
        value: "LeaseMate",
        etag: "etag",
        lastModified: "2026-01-02T00:00:00+00:00",
      },
    ],
    { label: "leasemate-marketing" },
  );
  assert.match(md, /`\(none\)`/);
  assert.match(md, /LeaseMate/);
});

test("empty stdin fails", () => {
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    input: "  \n",
    env: {
      ...process.env,
      APP_CONFIG_KEY_PREFIXES: PREFIXES,
      APP_CONFIG_LABEL: "leasemate-marketing",
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /empty/);
});

function parsePrefixesForTest() {
  return PREFIXES.split(",");
}

test("#82: app prefixes, product first, the repo prefix wins, prefixes stripped", () => {
  const { applied, audit, skipped } = applyAppPrefixedKv(loadFixture("app-prefix.json"), {
    prefixes: PREFIXES,
    appPrefix: "leasemate,leasemate-marketing",
  });
  assert.deepEqual(Object.fromEntries(applied.map((r) => [r.key, r.value])), {
    PUBLIC_SITE_NAME: "LeaseMate Marketing",
    PUBLIC_LEAD_INTAKE_ENABLED: "false",
    GHA_PAGES_BASE_URL: "https://leasemate.example.test",
    NEXT_PUBLIC_APP_URL: "https://app.leasemate.example.test",
  });
  // Non-public names, the reference outside key_prefixes, a variant label,
  // another repo, another product and an unprefixed key are skipped.
  assert.equal(skipped, 6);
  assert.equal(audit.length, 5);
  assert.ok(audit.every((row) => row.label === "(none)" && /^leasemate(-marketing)?:/.test(row.key)));
  assert.doesNotMatch(JSON.stringify({ applied, audit }), /should-not-appear/);
});

test("#82: the order of app prefixes decides who wins", () => {
  const { applied } = applyAppPrefixedKv(loadFixture("app-prefix.json"), {
    prefixes: PREFIXES,
    appPrefix: "leasemate-marketing,leasemate",
  });
  assert.equal(applied.find((r) => r.key === "PUBLIC_SITE_NAME").value, "LeaseMate");
});

test("#82: a Key Vault reference in a selected public key still fails", () => {
  assert.throws(
    () => applyAppPrefixedKv(loadFixture("app-prefix-keyvault-ref.json"), { prefixes: PREFIXES, appPrefix: "leasemate,leasemate-marketing" }),
    (err) => /Refusing Key Vault reference for leasemate-marketing:PUBLIC_SECRET_THING/.test(err.message) && !err.message.includes(KV_LEAK),
  );
});

test("#82: a bad name under an allowed prefix fails", () => {
  const items = [{ key: "leasemate:PUBLIC_BAD-NAME", label: null, value: "x" }];
  assert.throws(() => applyAppPrefixedKv(items, { prefixes: PREFIXES, appPrefix: "leasemate" }), /PUBLIC_BAD-NAME/);
});

test("#82: no key under any app prefix fails, live or snapshot; one empty prefix warns", () => {
  const other = [{ key: "inkads:PUBLIC_SITE_NAME", label: null, value: "x" }];
  assert.throws(
    () => applyAppPrefixedKv(other, { prefixes: PREFIXES, appPrefix: "leasemate", snapshot: "inkads-20261223-abc" }),
    /No unlabeled key under leasemate: in snapshot "inkads-20261223-abc" \(1 other key\(s\)\)\. Check app_prefix and the snapshot name\./,
  );
  assert.throws(
    () => applyAppPrefixedKv(other, { prefixes: PREFIXES, appPrefix: "leasemat,leasemate-marketin" }),
    /No unlabeled key under leasemat: or leasemate-marketin: in the store/,
  );
  // Keys under the prefix but outside key_prefixes still count.
  const internal = [{ key: "leasemate:POSTGRES_HOST", label: null, value: "x" }];
  const r = applyAppPrefixedKv(internal, { prefixes: PREFIXES, appPrefix: "leasemate", snapshot: "s" });
  assert.equal(r.applied.length, 0);
  assert.deepEqual(r.warnings, []);
  // An empty repo prefix warns; the product values apply.
  const w = applyAppPrefixedKv(loadFixture("app-prefix.json"), { prefixes: PREFIXES, appPrefix: "leasemate,leasemate-web" });
  assert.equal(w.applied.find((row) => row.key === "PUBLIC_SITE_NAME").value, "LeaseMate");
  assert.deepEqual(w.warnings, ["No unlabeled key under leasemate-web: in the store; check app_prefix for a typo. Only leasemate: values apply."]);
  // A typo in the product prefix warns; the repo values apply.
  const t = applyAppPrefixedKv(loadFixture("app-prefix.json"), { prefixes: PREFIXES, appPrefix: "leasemat,leasemate-marketing" });
  assert.deepEqual(t.applied.map((row) => row.key).sort(), ["GHA_PAGES_BASE_URL", "PUBLIC_SITE_NAME"]);
  assert.match(t.warnings.join(), /No unlabeled key under leasemat: in the store/);
});

test("#82: key_prefixes with no prefix left still fails in app prefix mode", () => {
  const items = [{ key: "leasemate:PUBLIC_X", label: null, value: "1" }];
  assert.throws(() => applyAppPrefixedKv(items, { prefixes: " , ", appPrefix: "leasemate" }), /APP_CONFIG_KEY_PREFIXES is empty/);
});

test("#82: parseAppPrefixes accepts one or two lowercase prefixes", () => {
  assert.deepEqual(parseAppPrefixes("leasemate"), ["leasemate"]);
  assert.deepEqual(parseAppPrefixes(" leasemate ,\nleasemate-marketing "), ["leasemate", "leasemate-marketing"]);
  assert.deepEqual(parseAppPrefixes(""), []);
  for (const bad of ["LeaseMate", "leasemate:", "-x", "1x", "a b", "lease*", "a,b,c", "a,a"]) {
    assert.throws(() => parseAppPrefixes(bad), Error, bad);
  }
  assert.throws(() => applyAppPrefixedKv([], { prefixes: PREFIXES, appPrefix: " , " }), /APP_CONFIG_APP_PREFIX is empty/);
});

test("#82: summary names the store, the source and the order", () => {
  const md = appPrefixSummaryMarkdown([], { store: "s", snapshot: "snap-1", appPrefixes: ["a", "b"] });
  assert.match(md, /Store: `s`, snapshot `snap-1`\. Unlabeled keys under `a:`, then `b:`/);
  assert.match(appPrefixSummaryMarkdown([], { appPrefixes: ["a"] }), /live keys/);
});

test("#82: CLI in app prefix mode exports stripped names and never prints skipped keys", () => {
  const run = runCli("app-prefix.json", { APP_CONFIG_APP_PREFIX: "leasemate,leasemate-marketing", APP_CONFIG_SNAPSHOT: "snap-1" });
  assert.equal(run.result.status, 0, run.stderr);
  const env = readFileSync(run.envPath, "utf8");
  assert.match(env, /^PUBLIC_SITE_NAME<<APPCONFIG_[0-9a-f]+\nLeaseMate Marketing\n/m);
  assert.doesNotMatch(env, /leasemate:/);
  assert.match(readFileSync(run.outputPath, "utf8"), /^count=4$/m);
  assert.match(readFileSync(run.summaryPath, "utf8"), /snapshot `snap-1`/);
  assert.match(run.stdout, /appconfig skipped 6 key\(s\)/);
  assert.doesNotMatch(run.stdout, /::warning::/);
  const all = run.stdout + run.stderr + env + readFileSync(run.summaryPath, "utf8");
  assert.doesNotMatch(all, /should-not-appear|POSTGRES_HOST|SMTP_PASSWORD/);
});
