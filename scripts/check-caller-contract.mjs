#!/usr/bin/env node
/**
 * Caller-contract check for repositories that call security-scan.yml.
 *
 * Scans the caller's workflow files (not this shared repo's own contract).
 * Usage:
 *   node scripts/check-caller-contract.mjs [--root DIR] [--banned-steps PATH]
 *     [--enforce-banned-steps true|false] [--json-out PATH]
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { endWith } from "./end-with.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BANNED = join(THIS_DIR, "banned-steps.json");
const SHA_REF = /^[0-9a-fA-F]{40}$/;
// v2 is the App Configuration major to come (.github#203); v1 stays valid.
const MAJOR_REF = /^v[12](?:\.\d+\.\d+)?$/;
// A docker:// step pinned to an image digest (.github#410, .github#412).
const DOCKER_DIGEST_USES = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

function isMain() {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

// A YAML date (SINCE: 2026-01-01), as a value or a key, is valid in a
// workflow and becomes its ISO string instead of a parse error
// (.github#183). Other keys convert as json.dump does (true, null, 1).
const YAML_TO_JSON = [
  "import json,sys,yaml",
  "def key(k):",
  "    if isinstance(k, str): return k",
  "    if isinstance(k, bool) or k is None: return json.dumps(k)",
  "    return str(k)",
  "def fix(o):",
  "    if isinstance(o, dict): return {key(k): fix(v) for k, v in o.items()}",
  "    if isinstance(o, list): return [fix(v) for v in o]",
  "    return o",
];

export function loadYaml(text) {
  const proc = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      [
        ...YAML_TO_JSON,
        "try:",
        "    loaded = yaml.safe_load(sys.stdin)",
        // Only the line: the error's text can quote the file.
        "except yaml.MarkedYAMLError as err:",
        "    mark = err.problem_mark or err.context_mark",
        "    sys.exit(f'line {mark.line + 1}' if mark else 1)",
        "json.dump(fix(loaded), sys.stdout, default=str)",
      ].join("\n"),
    ],
    { input: text, encoding: "utf8", cwd: tmpdir() },
  );
  // `error` too: past the output limit Python may still end with 0 before it
  // is stopped, with only part of its output here (.github#488).
  if (proc.error || proc.status !== 0) {
    // A line of its own: a Python traceback names lines of the program above.
    const lineMatch = /^line (\d+)$/m.exec(proc.stderr || "");
    const error = new Error("YAML parse error");
    error.line = lineMatch ? Number(lineMatch[1]) : 0;
    throw error;
  }
  if (!proc.stdout) {
    return null;
  }
  try {
    return JSON.parse(proc.stdout);
  } catch {
    // A value JSON does not have (.nan, .inf). JSON.parse's message quotes
    // the file.
    throw new Error("YAML parse error");
  }
}

// The most output spawnSync takes by default, so the most loadYaml accepts.
const MAX_JSON = 1024 * 1024;
const BATCH_FILES = 200;
const BATCH_CHARS = 1024 * 1024;
const MAX_BATCH_JSON = 8 * MAX_JSON;

// Reads many texts with one Python: starting one per file took nearly all of
// the time (.github#488). Returns the JSON of each text, or "" where
// loadYaml has to decide: the text does not parse, its JSON is longer than
// loadYaml accepts, or this Python was stopped. The list is shorter than
// `texts` when the batch reached its own limit: the rest needs a new batch.
function yamlToJson(texts) {
  const proc = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      [
        ...YAML_TO_JSON,
        "import io",
        // Stops at the limit while it writes, as loadYaml does.
        "class Out(io.StringIO):",
        "    def __init__(self, limit):",
        "        super().__init__()",
        "        self.left = limit",
        "    def write(self, part):",
        "        self.left -= len(part)",
        "        if self.left < 0: raise OverflowError",
        "        return super().write(part)",
        `left = ${MAX_BATCH_JSON}`,
        "for text in json.load(sys.stdin):",
        `    if left < ${MAX_JSON}: break`,
        "    line = ''",
        "    try:",
        `        out = Out(${MAX_JSON})`,
        // Line ends as sys.stdin reads them in loadYaml.
        "        json.dump(fix(yaml.safe_load(io.StringIO(text, newline=None))), out, default=str)",
        "        line = out.getvalue()",
        "    except Exception:",
        "        pass",
        "    left -= len(line)",
        "    print(line, flush=True)",
      ].join("\n"),
    ],
    { input: JSON.stringify(texts), encoding: "utf8", cwd: tmpdir(), maxBuffer: Infinity },
  );
  // Only whole lines: the last one may be cut when Python was stopped.
  const lines = (proc.stdout || "").split("\n").slice(0, -1);
  return proc.status === 0 ? lines : texts.map((_, i) => lines[i] || "");
}

// loadYaml for a list of files: the same value or the same error for each.
// `ahead()` lists the files likely to be asked for next, as [key, path]; a
// key can come more than once, and its file is read only when it is new.
function yamlReader(ahead) {
  const known = new Map();
  return (key, text) => {
    if (!known.has(key)) {
      const batch = new Map([[key, text]]);
      let chars = text.length;
      for (const [nextKey, path] of ahead()) {
        if (batch.size >= BATCH_FILES || chars > BATCH_CHARS) break;
        if (known.has(nextKey) || batch.has(nextKey)) continue;
        let nextText;
        try {
          nextText = readFileSync(path, "utf8");
        } catch {
          // Reported when its turn comes.
          continue;
        }
        chars += nextText.length;
        if (chars <= BATCH_CHARS) batch.set(nextKey, nextText);
      }
      const json = batch.size > 1 ? yamlToJson([...batch.values()]) : [""];
      [...batch.keys()].slice(0, json.length).forEach((k, i) => known.set(k, json[i]));
    }
    const json = known.get(key);
    known.set(key, "");
    if (json) {
      try {
        return JSON.parse(json);
      } catch {
        // NaN, for one: loadYaml gives the error.
      }
    }
    return loadYaml(text);
  };
}

export function loadBannedSteps(path = DEFAULT_BANNED) {
  const loaded = JSON.parse(readFileSync(path, "utf8"));
  const steps = loaded && Array.isArray(loaded.steps) ? loaded.steps : [];
  return steps.map((entry) => {
    const usesContains = entry.usesContains;
    return {
      id: String(entry.id || ""),
      replacement: String(entry.replacement || ""),
      enforce: entry.enforce === true,
      usesContains: Array.isArray(usesContains)
        ? usesContains.map(String)
        : usesContains
          ? [String(usesContains)]
          : [],
      runPattern: typeof entry.runPattern === "string" && entry.runPattern
        ? new RegExp(entry.runPattern, "i")
        : null,
      flipWhen: typeof entry.flip_when === "string" ? entry.flip_when : "",
    };
  });
}

function listYaml(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .filter((name) => name !== "actions.lock")
    .map((name) => join(dir, name))
    .sort();
}

export function listCallerWorkflowFiles(root) {
  return [
    ...listYaml(join(root, ".github", "workflows")),
    ...listYaml(join(root, "workflow-templates")),
  ];
}

const MAX_SHOWN_PATH = 1000;

// The caller's own composite and container actions (.github#426): every
// action.yml or action.yaml under actions/ or .github/actions/, at any
// depth. The runner follows symbolic links, so the walk does too, but only
// to targets inside the repository and never into a directory twice. A
// link out of the repository, or an entry that can't be read, is returned
// in `skipped` with the reason, so it is reported rather than passed.
export function walkCallerActionFiles(root, boundary = root, exclude = []) {
  const files = [];
  const skipped = [];
  let realRoot;
  let realScan;
  try {
    realRoot = realpathSync(boundary);
    realScan = realpathSync(root);
  } catch {
    return { files, skipped };
  }
  const within = (real, base) => real === base || real.startsWith(base + sep);
  const inside = (real) => within(real, realRoot);
  const excluded = (real) => exclude.some((base) => within(real, base));
  const seen = new Set();
  let startReal = "";
  const isActionName = (name) => name === "action.yml" || name === "action.yaml";
  // `dir` is the path as the caller sees it, for messages; `known` is its
  // real path when the caller already resolved it. Entries are resolved
  // from the real path, so no call re-resolves a long chain of links
  // (.github#427 round 5). It yields each subdirectory instead of calling
  // itself, so depth never uses the JS stack (.github#448); see `walk`.
  const visit = function* (dir, start, known) {
    let real;
    let names;
    try {
      real = known || realpathSync(dir);
      // The start directories too: actions/ itself may be a link.
      if (!inside(real)) {
        skipped.push({ path: dir, reason: "is a symbolic link out of the repository" });
        return;
      }
      if (excluded(real)) {
        skipped.push({ path: dir, reason: EXCLUDED_REASON });
        return;
      }
      // A start directory that is the scan root or a parent of it
      // (actions -> . or ..) would walk all of it, the checkout root
      // included (.github#428).
      if (start && within(realScan, real)) {
        skipped.push({ path: dir, reason: "is a symbolic link to a parent directory" });
        return;
      }
      if (start) startReal = real;
      // A link up to a parent (actions/all -> ..) would walk the whole
      // checkout, the shared one security-scan adds included: report it.
      // A nested link back to the scan root is one too, wherever the start
      // directory led (.github#429).
      else if (startReal.startsWith(real + sep) || within(realScan, real)) {
        skipped.push({ path: dir, reason: "is a symbolic link to a parent directory" });
        return;
      }
      if (!statSync(real).isDirectory() || seen.has(real)) return;
      seen.add(real);
      names = readdirSync(real).sort();
    } catch (err) {
      // An error with no code is reported too, never passed silently
      // (.github#429). `dir` may be too long to look up, so try the real
      // path first (.github#448).
      if (existsSync(real || dir) || !(err && err.code)) skipped.push({ path: dir, reason: `can't be read (${err && err.code ? err.code : "error"})` });
      return;
    }
    // The runner loads action.yml, and action.yaml only when there is no
    // action.yml file, wherever a link to it leads (the same test as
    // resolveLocalAction; .github#428).
    let hasYml = false;
    try {
      hasYml = statSync(join(real, "action.yml")).isFile();
    } catch (err) {
      // An error with no code leaves the answer unknown: report the
      // directory instead of guessing (.github#429).
      if (!(err && err.code)) {
        skipped.push({ path: dir, reason: "can't be read (error)" });
        return;
      }
      hasYml = false;
    }
    // Through many links the path as the caller sees it grows without limit,
    // and every open directory keeps one: go on from the real path instead
    // (.github#448). Only here, so a refused link keeps its own name.
    const shown = dir.length - root.length > MAX_SHOWN_PATH ? real : dir;
    for (const name of names) {
      if (name === "node_modules" || name === ".git") continue;
      if (name === "action.yaml" && hasYml) continue;
      const path = join(shown, name);
      // Only a directory or an action file can hold an action: any other
      // entry that can't be resolved, or leads out, is not reported.
      let isDir = false;
      let unknown = false;
      try {
        isDir = statSync(join(real, name)).isDirectory();
      } catch (err) {
        isDir = false;
        unknown = !(err && err.code);
      }
      // An entry whose kind is unknown might hold an action: report it.
      const relevant = isDir || unknown || isActionName(name);
      try {
        // `real` has no link in it, so only a link needs resolving, which
        // looks up every parent again (.github#488).
        const entry = join(real, name);
        const target = lstatSync(entry).isSymbolicLink() ? realpathSync(entry) : entry;
        if (!inside(target)) {
          if (relevant) skipped.push({ path, reason: "is a symbolic link out of the repository" });
          continue;
        }
        if (excluded(target)) {
          if (relevant) skipped.push({ path, reason: EXCLUDED_REASON });
          continue;
        }
        const stat = statSync(target);
        if (stat.isDirectory()) {
          yield [path, target];
        } else if (stat.isFile() && isActionName(name)) {
          files.push(path);
        }
      } catch (err) {
        if (relevant || !(err && err.code)) skipped.push({ path, reason: `can't be read (${err && err.code ? err.code : "error"})` });
      }
    }
  };
  // Depth first, in the order of a recursive walk: the last open directory
  // goes on until it yields a subdirectory or ends.
  const walk = (start) => {
    const open = [visit(start, true, "")];
    while (open.length > 0) {
      const { value, done } = open.at(-1).next();
      if (done) open.pop();
      else open.push(visit(value[0], false, value[1]));
    }
  };
  walk(join(root, "actions"));
  walk(join(root, ".github", "actions"));
  return { files, skipped };
}

export function listCallerActionFiles(root) {
  return walkCallerActionFiles(root).files;
}

// The local actions (uses: ./path) a workflow's steps or a composite
// action's steps name. A job-level uses: ./ is a reusable workflow, which
// is already read as a workflow file.
function localStepUses(loaded) {
  const out = [];
  const add = (steps) => {
    if (!Array.isArray(steps)) return;
    for (const step of steps) {
      if (step && typeof step === "object" && typeof step.uses === "string" && step.uses.startsWith("./")) out.push(step.uses);
    }
  };
  const jobs = loaded && loaded.jobs && typeof loaded.jobs === "object" && !Array.isArray(loaded.jobs) ? loaded.jobs : {};
  for (const job of Object.values(jobs)) {
    if (job && typeof job === "object") add(job.steps);
  }
  const runs = loaded && loaded.runs && typeof loaded.runs === "object" && !Array.isArray(loaded.runs) ? loaded.runs : null;
  if (runs) add(runs.steps);
  return out;
}

// The action file a local uses: names, as the runner resolves it from the
// repository root: <path>/action.yml, else <path>/action.yaml. Returns
// { file } (null when there is none) or { skipped } when the path leaves
// the repository.
function resolveLocalAction(root, uses, exclude = []) {
  const dir = join(root, uses.slice(2));
  const lexical = relative(root, dir);
  if (lexical === ".." || lexical.startsWith(`..${sep}`)) {
    return { skipped: { path: dir, reason: "is outside the repository" } };
  }
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { file: null };
  }
  for (const name of ["action.yml", "action.yaml"]) {
    const file = join(dir, name);
    let real;
    try {
      real = realpathSync(file);
    } catch {
      continue;
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      return { skipped: { path: file, reason: "is a symbolic link out of the repository" } };
    }
    if (exclude.some((base) => real === base || real.startsWith(base + sep))) {
      return { skipped: { path: file, reason: EXCLUDED_REASON } };
    }
    try {
      if (statSync(real).isFile()) return { file };
    } catch {
      continue;
    }
  }
  return { file: null };
}

// security-scan's own checkout of this repository sits inside the
// caller's workspace; its actions are not the caller's (.github#428). A
// reference into it is still reported, not skipped: a caller that commits
// files at that path runs them in its own CI, while the scan sees this
// repository's copy (.github#429).
const EXCLUDED_REASON = "is in a directory the scan excludes (the shared checkout)";

// A real path, or the resolved path when it can't be resolved (.github#428:
// a symbolic link in the workspace path would otherwise make every message
// a ../ path).
function realOrResolved(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// Findings from a caller's action.yml are warnings for one v1 release, then
// errors with .github#412 step 2 (.github#426, Pato's .github#412 option A).
const ACTION_FILE_NOTE = "a warning in an action.yml for now; an error from the next v1 release (.github#426)";

function repoOfUses(uses) {
  const at = uses.lastIndexOf("@");
  return at === -1 ? uses : uses.slice(0, at);
}

function refOfUses(uses) {
  const at = uses.lastIndexOf("@");
  return at === -1 ? "" : uses.slice(at + 1);
}

export function classifyUses(uses) {
  if (typeof uses !== "string" || uses.trim() === "") {
    return { ok: false, reason: "empty uses" };
  }
  if (uses.startsWith("./")) {
    return { ok: true, kind: "local" };
  }
  // A tag can be moved, so the image a job runs could change with no diff.
  // A warning for one v1 release, then an error (.github#412, Pato's
  // option A, 29 Dec 2026).
  if (uses.startsWith("docker://")) {
    if (DOCKER_DIGEST_USES.test(uses)) {
      return { ok: true, kind: "docker" };
    }
    return {
      ok: true,
      kind: "docker",
      warning: `docker:// image not pinned by digest: ${uses}; pin it as docker://<image>@sha256:<digest>. This becomes an error in the next v1 release (.github#412)`,
    };
  }
  const repo = repoOfUses(uses);
  const ref = refOfUses(uses);
  if (!ref) {
    return { ok: false, reason: `unpinned uses: ${uses}` };
  }
  if (SHA_REF.test(ref)) {
    return { ok: true, kind: "sha" };
  }
  if (repo.startsWith("singleton-sd/") && MAJOR_REF.test(ref)) {
    return { ok: true, kind: ref.slice(0, 2) };
  }
  if (repo.startsWith("singleton-sd/")) {
    return {
      ok: false,
      reason: `singleton-sd ref must be a 40-hex SHA, @v1, @v1.x.y, @v2, or @v2.x.y; got ${uses}`,
    };
  }
  return {
    ok: false,
    reason: `third-party action pinned by tag or branch: ${uses}`,
  };
}

function usesContainsNeedle(uses, needle) {
  const repo = repoOfUses(uses).toLowerCase();
  const want = needle.toLowerCase();
  return repo === want || repo.endsWith(`/${want}`);
}

function collectFindings(rel, loaded, banned, enforceBannedSteps) {
  const errors = [];
  const warnings = [];

  function checkUses(uses) {
    const classified = classifyUses(uses);
    if (!classified.ok) {
      errors.push({
        rule: "unpinned-uses",
        message: `${rel}: ${classified.reason}`,
      });
    } else if (classified.warning) {
      warnings.push({
        rule: "docker-digest",
        message: `${rel}: ${classified.warning}`,
      });
    }
    for (const entry of banned) {
      const hitUses = entry.usesContains.some((needle) =>
        usesContainsNeedle(uses, needle),
      );
      if (!hitUses) {
        continue;
      }
      const finding = {
        rule: entry.id,
        message: `${rel}: banned step ${entry.id}; use ${entry.replacement}`,
      };
      if (entry.enforce && enforceBannedSteps) {
        errors.push(finding);
      } else {
        warnings.push(finding);
      }
    }
  }

  function checkRun(run) {
    for (const entry of banned) {
      if (!entry.runPattern || !entry.runPattern.test(run)) {
        continue;
      }
      const finding = {
        rule: entry.id,
        message: `${rel}: banned step ${entry.id}; use ${entry.replacement}`,
      };
      if (entry.enforce && enforceBannedSteps) {
        errors.push(finding);
      } else {
        warnings.push(finding);
      }
    }
  }

  const jobs =
    loaded.jobs && typeof loaded.jobs === "object" && !Array.isArray(loaded.jobs)
      ? loaded.jobs
      : {};
  if (loaded.permissions === "read-all" || loaded.permissions === "write-all") {
    errors.push({
      rule: "job-permissions",
      message: `${rel}: top-level permissions: ${loaded.permissions}; list the scopes instead (permissions: {} at the top is usual)`,
    });
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      continue;
    }
    if (typeof job.uses === "string") {
      checkUses(job.uses);
    }
    // .github#124: a job that calls a reusable workflow or runs steps must
    // declare its own permissions (least privilege per job, rules/ci.md).
    // A top-level block does not count; `permissions: {}` does.
    const runsSomething = typeof job.uses === "string" || Array.isArray(job.steps);
    const hasOwn =
      Object.prototype.hasOwnProperty.call(job, "permissions") &&
      job.permissions !== null &&
      job.permissions !== undefined;
    if (runsSomething && !hasOwn) {
      errors.push({
        rule: "job-permissions",
        message: `${rel}: job ${JSON.stringify(jobId)} has no permissions: block of its own; declare the scopes it needs (permissions: {} for none)`,
      });
    }
    // docs/contract.md: never read-all or write-all, at job or top level.
    if (job.permissions === "read-all" || job.permissions === "write-all") {
      errors.push({
        rule: "job-permissions",
        message: `${rel}: job ${JSON.stringify(jobId)} uses permissions: ${job.permissions}; list the scopes it needs instead`,
      });
    }
    if (job.secrets === "inherit") {
      errors.push({
        rule: "secrets-inherit",
        message: `${rel}: secrets: inherit is forbidden`,
      });
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== "object" || Array.isArray(step)) {
        continue;
      }
      if (typeof step.uses === "string") {
        checkUses(step.uses);
      }
      if (typeof step.run === "string") {
        checkRun(step.run);
      }
    }
  }

  return { errors, warnings };
}

// A Docker container action's runs.image: the runner matches using: docker
// and the docker:// prefix in any case (as lint-contract does, .github#410).
const DOCKER_IMAGE_DIGEST = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

function collectActionFindings(rel, loaded, banned, enforceBannedSteps) {
  const runs = loaded.runs && typeof loaded.runs === "object" && !Array.isArray(loaded.runs) ? loaded.runs : {};
  const using = String(runs.using ?? "").toLowerCase();
  let found = { errors: [], warnings: [] };
  if (using === "composite" && Array.isArray(runs.steps)) {
    // The same step checks as a workflow job's, without job-level rules.
    // The runner matches docker:// in any case, so the prefix is folded
    // here (a workflow file keeps its current, stricter rule).
    const steps = runs.steps.map((step) =>
      step && typeof step === "object" && typeof step.uses === "string" && step.uses.slice(0, 9).toLowerCase() === "docker://"
        ? { ...step, uses: `docker://${step.uses.slice(9)}` }
        : step,
    );
    found = collectFindings(rel, { jobs: { composite: { permissions: {}, steps } } }, banned, enforceBannedSteps);
  }
  const warnings = [...found.errors, ...found.warnings];
  const image = runs.image;
  if (
    using === "docker" &&
    typeof image === "string" &&
    image.slice(0, 9).toLowerCase() === "docker://" &&
    !DOCKER_IMAGE_DIGEST.test(`docker://${image.slice(9)}`)
  ) {
    warnings.push({
      rule: "docker-digest",
      message: `${rel}: runs.image ${image} is not pinned by digest; pin it as docker://<image>@sha256:<digest>`,
    });
  }
  return warnings.map((item) => ({ ...item, message: `${item.message} (${ACTION_FILE_NOTE})` }));
}

export function checkCallerContract(root, options = {}) {
  const enforceBannedSteps = options.enforceBannedSteps !== false;
  // Tests replace these two to reach the safety nets below: no known input
  // makes them throw (.github#448).
  const stepUses = options.localStepUses || localStepUses;
  const resolveAction = options.resolveLocalAction || resolveLocalAction;
  const banned = options.bannedSteps || loadBannedSteps(options.bannedStepsPath);
  const files = listCallerWorkflowFiles(root);
  const errors = [];
  const warnings = [];
  const localRefs = [];
  // The runner resolves uses: ./path from the checkout root, which differs
  // from root when security-scan's working_directory is set.
  const repoRoot = realOrResolved(options.repoRoot ? options.repoRoot : root);
  const scanRoot = realOrResolved(root);
  const exclude = (options.exclude || []).filter(Boolean).map(realOrResolved);

  if (files.length === 0) {
    errors.push({
      rule: "no-workflows",
      message: "no workflow files under .github/workflows or workflow-templates",
    });
    return { errors, warnings, files };
  }

  const readWorkflow = yamlReader(() => files.map((file) => [file, file]));
  for (const file of files) {
    const rel = relative(root, file).replace(/\\/g, "/");
    const raw = readFileSync(file, "utf8");
    let loaded;
    try {
      loaded = readWorkflow(file, raw);
    } catch (err) {
      const line = err && typeof err.line === "number" && err.line > 0 ? err.line : 0;
      errors.push({
        rule: "yaml-parse",
        message: line
          ? `YAML parse error in ${rel} at line ${line}`
          : `YAML parse error in ${rel}`,
      });
      continue;
    }
    if (!loaded || typeof loaded !== "object") {
      errors.push({
        rule: "yaml-parse",
        message: `${rel}: expected a mapping`,
      });
      continue;
    }
    const found = collectFindings(rel, loaded, banned, enforceBannedSteps);
    errors.push(...found.errors);
    warnings.push(...found.warnings);
    // A starter's uses: ./path names a path in a future caller, not here.
    try {
      if (rel.startsWith(".github/workflows/")) localRefs.push(...stepUses(loaded));
    } catch {
      // A malformed workflow is the workflow checks' to report.
    }
  }

  // Every finding here, a parse error included, is a warning (.github#426).
  // The action files are those under actions/ and .github/actions/, plus
  // every local action a workflow or a composite step names, wherever it
  // is (the runner loads ./tools/x as readily as ./actions/x). The walk is
  // scoped to the scan root (working_directory); a uses: ./path resolves
  // from the checkout root, as the runner resolves it. Links may point
  // anywhere in the checkout.
  const walked = walkCallerActionFiles(scanRoot, repoRoot, exclude);
  const actionFiles = [];
  const seenFiles = new Set();
  const skippedKeys = new Set();
  const unread = (item) => {
    const key = `${item.path}\n${item.reason}`;
    if (skippedKeys.has(key)) return;
    skippedKeys.add(key);
    warnings.push({
      rule: "action-unread",
      message: `${relative(repoRoot, item.path).replace(/\\/g, "/")} ${item.reason}, so its actions were not checked (${ACTION_FILE_NOTE})`,
    });
  };
  const queue = [...walked.files];
  walked.skipped.forEach(unread);
  const enqueueRefs = (refs) => {
    for (const ref of refs) {
      let resolved;
      try {
        resolved = resolveAction(repoRoot, ref, exclude);
      } catch (err) {
        unread({ path: join(repoRoot, ref.slice(2)), reason: `could not be checked (${err && err.name ? err.name : "error"})` });
        continue;
      }
      if (resolved.skipped) unread(resolved.skipped);
      else if (resolved.file) queue.push(resolved.file);
    }
  };
  enqueueRefs(localRefs);
  const reals = new Map();
  const realOf = (file) => {
    if (!reals.has(file)) {
      try {
        reals.set(file, realpathSync(file));
      } catch {
        reals.set(file, file);
      }
    }
    return reals.get(file);
  };
  const readAction = yamlReader(function* () {
    for (const file of queue) yield [realOf(file), realOf(file)];
  });
  while (queue.length > 0) {
    const file = queue.shift();
    const key = realOf(file);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);
    actionFiles.push(file);
    const rel = relative(repoRoot, file).replace(/\\/g, "/");
    let raw;
    try {
      raw = readFileSync(key, "utf8");
    } catch (err) {
      unread({ path: file, reason: `can't be read (${err && err.code ? err.code : "error"})` });
      continue;
    }
    let loaded;
    try {
      loaded = readAction(key, raw);
    } catch (err) {
      const line = err && typeof err.line === "number" && err.line > 0 ? err.line : 0;
      warnings.push({
        rule: "yaml-parse",
        message: `${line ? `YAML parse error in ${rel} at line ${line}` : `YAML parse error in ${rel}`} (${ACTION_FILE_NOTE})`,
      });
      continue;
    }
    if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
      warnings.push({ rule: "yaml-parse", message: `${rel}: expected a mapping (${ACTION_FILE_NOTE})` });
      continue;
    }
    // Whatever the file holds, a finding here never fails the scan.
    try {
      warnings.push(...collectActionFindings(rel, loaded, banned, enforceBannedSteps));
      enqueueRefs(stepUses(loaded));
    } catch (err) {
      unread({ path: file, reason: `could not be checked (${err && err.name ? err.name : "error"})` });
    }
  }

  return { errors, warnings, files: [...files, ...actionFiles] };
}

function parseArgs(argv) {
  const args = {
    root: process.cwd(),
    repoRoot: "",
    exclude: [],
    bannedStepsPath: DEFAULT_BANNED,
    enforceBannedSteps: true,
    jsonOut: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--root") {
      args.root = argv[i + 1] || args.root;
      i += 1;
    } else if (arg.startsWith("--root=")) {
      args.root = arg.slice("--root=".length);
    } else if (arg === "--exclude") {
      if (argv[i + 1]) args.exclude.push(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--exclude=")) {
      args.exclude.push(arg.slice("--exclude=".length));
    } else if (arg === "--repo-root") {
      args.repoRoot = argv[i + 1] || "";
      i += 1;
    } else if (arg.startsWith("--repo-root=")) {
      args.repoRoot = arg.slice("--repo-root=".length);
    } else if (arg === "--banned-steps") {
      args.bannedStepsPath = argv[i + 1] || args.bannedStepsPath;
      i += 1;
    } else if (arg.startsWith("--banned-steps=")) {
      args.bannedStepsPath = arg.slice("--banned-steps=".length);
    } else if (arg === "--enforce-banned-steps") {
      args.enforceBannedSteps = (argv[i + 1] || "true") !== "false";
      i += 1;
    } else if (arg.startsWith("--enforce-banned-steps=")) {
      args.enforceBannedSteps = arg.slice("--enforce-banned-steps=".length) !== "false";
    } else if (arg === "--json-out") {
      args.jsonOut = argv[i + 1] || "";
      i += 1;
    } else if (arg.startsWith("--json-out=")) {
      args.jsonOut = arg.slice("--json-out=".length);
    } else if (!arg.startsWith("-")) {
      args.root = arg;
    }
  }
  args.root = resolve(args.root);
  args.bannedStepsPath = resolve(args.bannedStepsPath);
  return args;
}

function uniqueRules(findings) {
  return [...new Set(findings.map((item) => item.rule).filter(Boolean))].sort();
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(
      "Usage: node scripts/check-caller-contract.mjs [--root DIR] [--repo-root DIR] [--exclude DIR]... [--banned-steps PATH] [--enforce-banned-steps true|false] [--json-out PATH]\n",
    );
    return 0;
  }
  const result = checkCallerContract(args.root, {
    bannedStepsPath: args.bannedStepsPath,
    enforceBannedSteps: args.enforceBannedSteps,
    repoRoot: args.repoRoot,
    exclude: args.exclude,
  });
  for (const warning of result.warnings) {
    process.stderr.write(`::warning::${escapeData(warning.message)}\n`);
    // A fixed prefix: a message can start with a caller's path (.github#427).
    process.stderr.write(`warning: ${printable(warning.message)}\n`);
  }
  for (const error of result.errors) {
    process.stderr.write(`::error::${escapeData(error.message)}\n`);
    process.stderr.write(`error: ${printable(error.message)}\n`);
  }
  const payload = {
    fileCount: result.files.length,
    errorCount: result.errors.length,
    warningCount: result.warnings.length,
    errorRules: uniqueRules(result.errors),
    warningRules: uniqueRules(result.warnings),
  };
  if (args.jsonOut) {
    writeFileSync(args.jsonOut, `${JSON.stringify(payload)}\n`);
  }
  if (result.errors.length > 0) {
    process.stdout.write(
      `check-caller-contract: failed (${payload.errorCount} error(s), rules: ${payload.errorRules.join(", ") || "none"})\n`,
    );
    return 1;
  }
  process.stdout.write(
    `check-caller-contract: passed (${payload.fileCount} file(s), ${payload.warningCount} warning(s))\n`,
  );
  return 0;
}

if (isMain()) {
  // A thrown error is one encoded ::error:: line, not Node's raw report with
  // the message and stack (a path from the caller can hold a CR or LF,
  // .github#261).
  let code = 1;
  try {
    code = main();
  } catch (err) {
    process.stderr.write(`::error::${escapeData(errorText(err))}\n`);
  }
  endWith(code);
}
