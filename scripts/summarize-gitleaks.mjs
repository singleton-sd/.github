#!/usr/bin/env node
/**
 * Fail-closed gitleaks report adapter.
 * Findings use exit code 2. Pass only when exit 0 and the report is a valid empty list.
 * Usage: node scripts/summarize-gitleaks.mjs EXIT_CODE REPORT_JSON DEST_FILE
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { errorText, escapeData } from "./workflow-command.mjs";

export const FINDINGS_EXIT_CODE = 2;

function isMain() {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

// A rule ID comes from the scanned repo's .gitleaks.toml, so one that is
// not a plain name is shown as "invalid-rule-id": it is printed on a plain
// line and written as one line of the results file (.github#365).
const RULE_ID = /^[A-Za-z0-9._-]{1,100}$/;

function rulesOf(findings) {
  return [
    ...new Set(
      findings
        .filter((item) => item && typeof item === "object")
        .map((item) => String(item.RuleID || item.Rule || "unknown"))
        .map((id) => (RULE_ID.test(id) ? id : "invalid-rule-id")),
    ),
  ].sort();
}

export function summarizeGitleaks(code, reportPath) {
  let findings = null;
  let valid = false;
  if (existsSync(reportPath)) {
    try {
      const raw = readFileSync(reportPath, "utf8");
      const loaded = raw.trim() ? JSON.parse(raw) : [];
      if (Array.isArray(loaded)) {
        findings = loaded;
        valid = true;
      }
    } catch {
      valid = false;
    }
  }

  if (code === 0 && valid && findings.length === 0) {
    return {
      status: "pass",
      count: 0,
      rules: [],
      note: "",
      operational: false,
      printed: ["gitleaks: 0 finding(s); rules: none"],
    };
  }

  if (code === FINDINGS_EXIT_CODE && valid && findings.length > 0) {
    const rules = rulesOf(findings);
    return {
      status: "fail",
      count: findings.length,
      rules,
      note: "",
      operational: false,
      printed: [
        `gitleaks: ${findings.length} finding(s); rules: ${rules.join(", ") || "none"}`,
      ],
    };
  }

  return {
    status: "fail",
    count: 0,
    rules: ["gitleaks-error"],
    note: "operational error",
    operational: true,
    printed: [`::error::gitleaks failed with exit ${code}`],
  };
}

export function writeGitleaksResult(dest, result) {
  writeFileSync(
    dest,
    `${result.status}\n${result.count}\n${result.rules.join(",")}\n${result.note}\n`,
    "utf8",
  );
}

if (isMain()) {
  // .github#311: a read or write failure is one encoded ::error:: line, not
  // Node's raw report.
  let result;
  try {
    const code = Number(process.argv[2]);
    const reportPath = process.argv[3];
    const dest = process.argv[4];
    result = summarizeGitleaks(code, reportPath);
    writeGitleaksResult(dest, result);
  } catch (error) {
    process.stdout.write(`::error::${escapeData(`summarize-gitleaks: ${errorText(error)}`)}\n`);
    process.exit(1);
  }
  for (const line of result.printed) {
    process.stdout.write(`${line}\n`);
  }
}
