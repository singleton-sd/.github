#!/usr/bin/env python3
"""Fail if a job that may mint an OIDC token can run code fetched at run time.

.github#209. A job holds id-token: write when its own permissions grant it,
when it sets none and the workflow's do, or when it sets none in a reusable
workflow that sets none (it inherits the caller's). For each such job this
reads every step's run: and shell:, defaults.run.shell, github-script's
with.script, local composite actions (nested ones too), the in-repo scripts
those run, inline python/node code (-c, -e, -p, heredocs), and sh -c and
eval strings. It fails closed:

1. Package managers. A command whose word is npm, pnpm, yarn, bun, npx,
   bunx, pnpx or corepack (also as a path's last part, or quoted) fails
   unless it is on this allowlist:
     npm ci --ignore-scripts [--no-audit] [--no-fund] [--prefix DIR]
     npm --version | npm config get KEY | npm view ARGS...
     npm pack|publish ARGS... with an exact --ignore-scripts token
   (--ignore-scripts=false does not count). In python3/node code, a
   subprocess of a package manager, a shell or a path fails, except
   npm view|config.
2. Docker. docker [OPTIONS] run|create fails unless the image is pinned by
   @sha256:<64 hex> (a variable the step's text reassigns does not count),
   the command has no ACTIONS_ID_TOKEN or docker.sock, and it uses only
   these options: -d, --rm, --init, -i, -t, --read-only, --name, -p,
   --pull, -w, --network (not host, container: or a variable), and
   -v SRC:DST:ro where SRC is literally ${RUNNER_TEMP}/path with no ..
   (no other variable) or a named volume. RUNNER_TEMP set in env:, or
   named in an id-token job other than as $RUNNER_TEMP, fails. It reads paths, not the filesystem: a symlink
   the step makes under $RUNNER_TEMP is not seen.
   Other docker subcommands fail unless they only read or stop containers
   (pull, logs, rm, stop, kill, ps, inspect, wait, version, info, images);
   podman, nerdctl, docker-compose and buildah fail. A container action fails (docker://, or a local
   action that is not composite: it gets the OIDC request variables), and
   so does a job container: without a digest.
3. Other fetches: pip install, pipx run, uvx, uv tool run, go install|run
   x@v, gem|cargo install, curl|wget piped (at any later pipe stage, also
   through sudo or env) to a shell or an interpreter reading its stdin.
4. A script or local action the check cannot resolve to a file in this
   repository is an error, not a pass. So are a node/python call with an
   option that loads other code (-r, --require, --import, --loader, -m,
   or NODE_OPTIONS/PYTHONPATH/PYTHONSTARTUP in env:), code github-script
   loads from anything but a package name, a step shell other than bash or sh
   (short options other than -l and -i, `-o NAME`, `--noprofile`, `--norc` and
   `--posix` pass; anything else in shell: is read as code), an env: that is an expression rather than a map, and composite
   actions nested deeper than 5 levels.

It guards against mistakes, not against someone who can edit this check:
it drops quoted messages and comments before rule 1 and 3 (a backslash-escaped
quote opens no quote), and reads only
the command forms above. When it refuses something safe, use an
allowlisted form or extend the allowlist in review.

Usage: id-token-jobs.py <repo root> <workflow file>...  Exit 1 on a finding.
"""
import os
import re
import shlex
import sys

import yaml

PMS = r"npm|pnpm|yarn|bun|npx|bunx|pnpx|corepack"
PM_WORD = re.compile(rf"(?:(?<=^)|(?<=[\s;&|(`=]))(?:[\w./-]*/)?({PMS})(?![\w.-])")
COMPARE = re.compile(r"(?:\[\[?|\btest)\s[^;&|]*\s(?:!=|==|=)\s*$")
OTHER_FETCH = re.compile(
    r"\b(?:uv\s+)?pip3?\s+install\b|\bpython3?\s+-m\s+pip\s+install\b|\bpipx\s+run\b"
    r"|\buvx\s|\buv\s+tool\s+run\b|\bgo\s+(?:install|run)\s+\S+@|\b(?:gem|cargo)\s+install\b"

)
RUNS_STDIN = {"sh", "bash", "zsh", "dash", "ksh", "ash", "python", "python3", "node", "perl", "ruby", "php", "bun", "deno"}


def piped_fetch(line):
    """curl|wget piped, at any later stage, to a shell or interpreter (also via sudo or env)."""
    for command in re.split(r"&&|\|\||[;&]", line):
        fetched = False
        for stage in command.split("|"):
            words = stage.split()
            # sudo/env, their options, VAR=value
            while words and (words[0] in ("sudo", "env") or words[0].startswith("-") or re.match(r"\w+=", words[0])):
                words = words[2:] if words[0] in ("-u", "-g", "-C", "-D", "-h", "-p", "-U", "-r", "-t") else words[1:]
            if not words:
                continue
            base = words[0].rsplit("/", 1)[-1]
            if base in ("curl", "wget"):
                fetched = True
            elif fetched and base in RUNS_STDIN and not (len(words) > 1 and words[1] in ("-c", "-e", "-m")):
                return stage.strip()
    return None
DOCKER = re.compile(r"(?:^|(?<=[\s;&|(`=]))(?:[\w./-]*/)?(docker-compose|docker|podman|nerdctl|buildah)(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:(?:container|image)\s+)?([\w-]+)")
DOCKER_READ = {"pull", "logs", "rm", "stop", "kill", "ps", "ls", "inspect", "wait", "version", "info", "images"}
DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")
# Words that may come before a command: if/while, !, env, time, sudo, exec,
# timeout N, nohup and VAR=value assignments.
PREFIX = r"(?:(?:if|while|until|!|env|time|sudo|exec|nohup|timeout\s+\S+|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*"
CMD_START = r"(?:^|[;&|(]|\bthen|\bdo|\belse)\s*" + PREFIX
CALL = re.compile(CMD_START + r"(bash|sh|source|\.|node|python3?)((?:\s+-\S+)*)\s+(\"(?:\$\([^)]*\)|[^\"])*\"|\S+)")
LOADS = re.compile(r"(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|-m)(?:[\s=]|$)")
DIRECT = re.compile(CMD_START + r"(\.{0,2}/?(?:[\w.-]+/)+[\w.-]+\.(?:sh|bash|mjs|js|py))(?=\s|$)")
INLINE = re.compile(r"\b(python3?|node)\b(?:\s+(?!-[cep]\s|--eval\s|--print\s)-\S+)*\s+(?:-[cep]|--eval|--print)\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
SH_INLINE = re.compile(r"(?:\b(?:bash|sh)\b(?:\s+-[^\sc]\S*)*\s+-[a-z]*c[a-z]*|\beval)\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
HEREDOC = re.compile(r"\b(python3?|node)\b[^\n]*<<-?\s*['\"]?(\w+)['\"]?[^\n]*\n(.*?)\n\s*\2\s*$", re.S | re.M)
JS_EXEC = re.compile(
    r"\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|run|sh|system|Popen|check_output|check_call|call)"
    r"\s*\(\s*\[?\s*['\"`]([^'\"`\s]+)['\"`\s]*(?:,\s*\[?\s*['\"`]([\w-]+))?"
)
SHELLS = {"sh", "bash", "zsh", "env", "dash"}
SEGMENT_END = re.compile(r"[;&|)`]")
NPM_CI_OK = {"--ignore-scripts", "--no-audit", "--no-fund"}
LOCAL_LOAD = re.compile(r"\b(?:require|import)\s*\(\s*(?![`'\"][\w@][\w@/.:-]*[`'\"]\s*\))")  # anything but a package name
# A backslash-escaped character outside quotes comes first, so `It\'s` opens no quote.
QUOTED = re.compile(r"\\.|\"(?:[^\"\\]|\\.)*\"|'[^']*'")


def env_of(owner, where, findings):
    """An env: map, or {} with a finding when it is an expression the check cannot read."""
    env = owner.get("env")
    if env is None or isinstance(env, dict):
        return env or {}
    findings.append(f"{where}: env is an expression ({env!r}), which the check cannot read")
    return {}


def plain_shell(shell):
    """True for `bash`/`sh` with only options, -o NAME and {0}: nothing for the check to follow."""
    words = str(shell).split()
    if not words or words[0] not in ("bash", "sh"):
        return False
    i = 1
    while i < len(words):
        w = words[i]
        if w == "{0}":
            i += 1
        elif re.fullmatch(r"-[a-zA-Z]+", w) and not re.search(r"[li]", w):
            # -l and -i source profile or rc files, which the check does not read
            # -o NAME (also -eo NAME): the next word names an option
            i += 2 if w.endswith("o") and i + 1 < len(words) and re.fullmatch(r"[a-z]+", words[i + 1]) else 1
        elif w in ("--noprofile", "--norc", "--posix"):
            i += 1
        else:
            return False  # --rcfile FILE and the like load code: read it as before
    return True


def grants(perms):
    return perms == "write-all" or (isinstance(perms, dict) and perms.get("id-token") == "write")


def code_problems(lang, code):
    """python3/node code: a subprocess of a package manager, shell or path."""
    out = []
    for m in JS_EXEC.finditer(code):
        cmd, sub = m.group(1), m.group(2)
        base = cmd.rsplit("/", 1)[-1]
        if re.fullmatch(PMS, base) or base in SHELLS or "/" in cmd:
            if not (base == "npm" and sub in ("view", "config") and "/" not in cmd):
                out.append(f"{lang} code runs {cmd} {sub or ''} outside the allowlist".rstrip())
    if OTHER_FETCH.search(code) or (lang.startswith("python") and re.search(r"\bos\.(?:system|exec\w*|spawn\w*|popen)\b", code)):
        out.append(f"{lang} code may fetch or run code; review and allowlist")
    return out


def lines(text):
    """Comment lines dropped, continuations joined; quotes kept."""
    text = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
    return re.sub(r"\\\n", " ", text).splitlines()


def unquote(m):
    s = m.group(0)
    if s[0] == "\\":
        return s  # an escaped character, not a quote
    inner = s[1:-1]
    if s[0] == '"' and ("$(" in inner or "`" in inner):
        return s  # command substitution: keep it to be read
    return inner if inner and not re.search(r"\s", inner) else '""'  # a bare word, or a dropped message


def clean(text):
    """lines(), trailing comments dropped, quotes resolved left to right."""
    out = []
    for line in lines(text):
        line = QUOTED.sub(lambda m: unquote(m).replace("#", "_"), line)  # a quoted # is not a comment
        out.append(re.sub(r"(^|\s)#(\s.*)?$", "", line))
    return out


def npm_ok(tokens):
    if not tokens or tokens[0] != "npm":
        return False
    rest = tokens[1:]
    if rest in (["--version"], ["-v"]):
        return True
    if len(rest) == 3 and rest[:2] == ["config", "get"]:
        return True
    if rest[:1] == ["view"]:
        return True
    if rest[:1] in (["pack"], ["publish"]):
        return "--ignore-scripts" in rest and not any(t.startswith("--ignore-scripts=") for t in rest)
    if rest[:1] == ["ci"]:
        args, i, seen = rest[1:], 0, False
        while i < len(args):
            if args[i] == "--prefix" and i + 1 < len(args):
                i += 2
                continue
            if args[i] not in NPM_CI_OK:
                return False
            seen = seen or args[i] == "--ignore-scripts"
            i += 1
        return seen
    return False


def shell_problems(text, env):
    out = []
    for line in clean(text):
        for m in PM_WORD.finditer(line):
            if COMPARE.search(line[: m.start()]):
                continue  # [ "$x" != npm ]: a comparison, not a command
            seg = SEGMENT_END.split(line[m.start(1):], 1)[0]
            if not npm_ok(seg.replace('"', " ").replace("'", " ").split()):
                out.append(f"runs a package manager outside the allowlist ({seg.strip()!r})")
        m = OTHER_FETCH.search(line)
        if m:
            out.append(f"fetches code at run time ({m.group(0).strip()!r})")
        if re.search(r"(?<![${\w])RUNNER_TEMP\b", line):
            out.append(f"sets or names RUNNER_TEMP other than as $RUNNER_TEMP ({line.strip()!r})")
        piped = piped_fetch(line)
        if piped:
            out.append(f"pipes fetched code to {piped!r}")
        for d in DOCKER.finditer(line):
            tool, sub = d.group(1), d.group(2)
            if tool != "docker":
                out.append(f"runs {tool}, which the check does not model ({line.strip()!r})")
            elif sub in ("run", "create"):
                out.extend(docker_problems(line[d.start():], env, text))
            elif sub not in DOCKER_READ:
                out.append(f"runs docker {sub}, which the check does not allow ({line.strip()!r})")
    return out


def expand(value, env):
    return re.sub(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", lambda m: str(env.get(m.group(1), m.group(0))), value)


# docker run|create options: only these pass. A bind source must be a
# path under the runner's temp dir with no .. (or a named volume).
RUN_FLAGS = {"-d", "--detach", "--rm", "--init", "-i", "-t", "-it", "--interactive", "--tty", "--read-only"}
RUN_VALUES = {"--name", "-p", "--publish", "--pull", "-w", "--workdir", "--network", "--net", "-v", "--volume"}
GLOBAL_VALUES = {"-H", "--host", "--context", "-c", "-l", "--log-level", "--config"}
MOUNT_SRC = re.compile(r"(?:\$\{RUNNER_TEMP\}|\$RUNNER_TEMP)(?:/[\w.-]+)*|[A-Za-z0-9][\w.-]*")


def docker_problems(seg, env, text):
    seg = SEGMENT_END.split(seg, 1)[0]
    try:
        raw = shlex.split(seg)
    except ValueError:
        return [f"has a docker command the check cannot read ({seg.strip()!r})"]
    bad = [w for w in ("ACTIONS_ID_TOKEN", "docker.sock") if w in expand(seg, env)]
    tokens = []
    for t in raw:  # -eFOO and -v/x:/y are -e FOO and -v /x:/y
        if re.fullmatch(r"-[evwupH]\S+", t) and not t.startswith("--"):
            tokens += [t[:2], t[2:]]
        else:
            tokens.append(t)
    i = 1
    while i < len(tokens) and tokens[i] not in ("run", "create"):
        i += 2 if tokens[i] in GLOBAL_VALUES else 1
    i += 1
    image = None
    while i < len(tokens):
        t = tokens[i]
        name, eq, val = t.partition("=")
        if t.startswith("-"):
            nxt = val if eq else (tokens[i + 1] if i + 1 < len(tokens) else "")
            if name not in RUN_FLAGS | RUN_VALUES:
                bad.append(f"option {name} is not allowed")
            elif name in ("--network", "--net") and (nxt == "host" or "$" in nxt or nxt.startswith("container:")):
                bad.append(f"{name} {nxt}")
            elif name in ("-v", "--volume"):
                src, _, rest = nxt.partition(":")  # literal text: no variable but RUNNER_TEMP is trusted
                if not rest.endswith(":ro") and rest != "ro":
                    bad.append(f"{name} {nxt} (not :ro)")
                if not MOUNT_SRC.fullmatch(src) or ".." in src.split("/") or "RUNNER_TEMP" in env:
                    bad.append(f"{name} {nxt} (source is not under the runner's temp dir)")
            i += 2 if (not eq and name in RUN_VALUES) else 1
            continue
        image = t
        break
    if image is None:
        bad.append("no image")
    else:
        var = re.fullmatch(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", image)
        if var and re.search(rf"(?:^|[\s;&|(]|export\s+){var.group(1)}=", text, re.M):
            bad.append(f"image {image} is reassigned in the step")
        resolved = expand(image, env)
        if "$" in resolved or not DIGEST.search(resolved):
            bad.append(f"image {image!r} not pinned by @sha256 digest")
    return [f"runs docker unsafely ({', '.join(bad)}): {seg.strip()!r}"] if bad else []


SCRIPT_DIR_VAR = re.compile(
    r"^\s*([A-Za-z_][A-Za-z0-9_]*)=\"\$\(cd \"\$\(dirname \"(?:\$0|\$\{BASH_SOURCE\[0\]\})\"\)\" && pwd\)\"\s*$", re.M
)


def resolve(root, raw, cwd, script_dir, dir_vars=()):
    path = raw.strip("\"'")
    base = cwd
    for var in dir_vars:
        for prefix in (f"${{{var}}}/", f"${var}/"):
            if path.startswith(prefix):
                path, base = path[len(prefix):], script_dir
    for prefix in ("${GITHUB_WORKSPACE}/", "$GITHUB_WORKSPACE/", "${{ github.workspace }}/"):
        if path.startswith(prefix):
            path, base = path[len(prefix):], root
    for prefix in ("${REPO_ROOT}/", "$REPO_ROOT/"):
        if path.startswith(prefix):
            path, base = path[len(prefix):], root
    for prefix in ('$(dirname "$0")/', '$(dirname "${BASH_SOURCE[0]}")/', '$(dirname "$BASH_SOURCE")/'):
        if path.startswith(prefix):
            path, base = path[len(prefix):], script_dir
    if path.startswith("./"):
        path = path[2:]
    if path.startswith(".github-workflows-src/"):
        path, base = path[len(".github-workflows-src/"):], root
    if "$" in path or path.startswith("/") or base is None:
        return None
    full = os.path.realpath(os.path.join(base, path))
    if not full.startswith(os.path.realpath(root) + os.sep) or not os.path.isfile(full):
        return None
    return full


def scan_text(root, text, env, where, cwd, script_dir, seen, findings):
    for m in INLINE.finditer(text):
        code = m.group(3) if m.group(3) is not None else m.group(4).replace('\\"', '"')
        for problem in code_problems(m.group(1), code):
            findings.append(f"{where}: {problem}")

    for m in SH_INLINE.finditer(text):
        code = m.group(2) if m.group(2) is not None else m.group(3).replace('\\"', '"')
        scan_text(root, code, env, f"{where} (sh -c)", cwd, script_dir, seen, findings)

    def cut(m):
        for problem in code_problems(m.group(1), m.group(3)):
            findings.append(f"{where}: {problem}")
        return m.group(0).split("\n", 1)[0] + "\n" + m.group(2)

    text = HEREDOC.sub(cut, text)
    dir_vars = SCRIPT_DIR_VAR.findall(text) if script_dir else []
    for problem in shell_problems(text, env):
        findings.append(f"{where}: {problem}")
    for line in lines(text):
        targets = []
        for m in CALL.finditer(line):
            runner, opts, target = m.group(1), m.group(2), m.group(3)
            inline = r"(^|\s)(-[cep]|--eval|--print)(\s|$)" if runner == "node" else r"(^|\s)-[a-z]*c[a-z]*(\s|$)"
            if target in ("-", "-c", "-e", "-p") or re.search(inline, opts) or target.startswith(("'", "-")):
                continue  # inline code: read above
            if runner.startswith(("node", "python")) and LOADS.search(opts + " " + target):
                findings.append(f"{where}: runs {runner}{opts} {target}, which loads code the check does not follow")
                continue
            if runner == "." and target in ("==", "="):
                continue
            targets.append((runner, target))
        targets += [("run", m.group(1)) for m in DIRECT.finditer(line)]
        for runner, target in targets:
            path = resolve(root, target, cwd, script_dir, dir_vars)
            if path is None:
                findings.append(f"{where}: runs {runner} {target}, which the check cannot resolve to a file in this repository")
            else:
                scan_file(root, path, env, cwd, seen, findings)


def scan_file(root, path, env, cwd, seen, findings):
    if path in seen:
        return
    seen.add(path)
    rel = os.path.relpath(path, root)
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    if path.endswith((".mjs", ".js", ".cjs")):
        findings.extend(f"{rel}: {p}" for p in code_problems("node", text))
    elif path.endswith(".py"):
        findings.extend(f"{rel}: {p}" for p in code_problems("python", text))
    else:
        scan_text(root, text, env, rel, cwd, os.path.dirname(path), seen, findings)


def scan_steps(root, steps, env, where, cwd, seen, findings, depth=0):
    for index, step in enumerate(steps or []):
        label = step.get("name") or step.get("uses") or f"step {index + 1}"
        swhere = f"{where} step '{label}'"
        own = env_of(step, swhere, findings)
        senv = {**env, **own}
        for var in ("NODE_OPTIONS", "PYTHONSTARTUP", "PYTHONPATH"):
            if var in own and (var != "NODE_OPTIONS" or LOADS.search(" " + str(own[var]))):
                findings.append(f"{swhere}: env {var} loads code the check does not follow")
        scwd = os.path.join(root, str(step["working-directory"])) if step.get("working-directory") else cwd
        if scwd and "$" in scwd:
            scwd = None  # outside the repo: a relative script path there cannot be resolved
        uses = str(step.get("uses") or "")
        if uses.startswith("docker://"):
            findings.append(f"{swhere}: uses a container action ({uses}), which gets the OIDC request variables")
        if re.match(r"^actions/github-script@", uses):
            script = str((step.get("with") or {}).get("script") or "")
            for problem in code_problems("node", script):
                findings.append(f"{swhere}: {problem}")
            if LOCAL_LOAD.search(script):
                findings.append(f"{swhere}: github-script loads local code, which the check does not follow")
        if step.get("shell") and not re.match(r"^(?:bash|sh)(?:\s|$)", str(step["shell"])):
            findings.append(f"{swhere}: shell {step['shell']!r} is not bash or sh, so the check cannot read its run:")
        for key in ("run", "shell"):
            if step.get(key) and not (key == "shell" and plain_shell(step[key])):
                scan_text(root, str(step[key]), senv, f"{swhere} ({key})", scwd, None, seen, findings)
        if uses.startswith("./"):
            m = re.match(r"^\./(?:\.github-workflows-src/)?(actions/[A-Za-z0-9_-]+)/?$", uses)
            action = None
            if m:
                for name in ("action.yml", "action.yaml"):
                    if os.path.isfile(os.path.join(root, m.group(1), name)):
                        action = os.path.join(root, m.group(1), name)
            if action is None:
                findings.append(f"{swhere}: local action {uses} cannot be resolved")
                continue
            if depth >= 5:
                findings.append(f"{swhere}: local action {uses} is nested deeper than the check follows")
                continue
            if action in seen:
                continue
            seen.add(action)
            with open(action, encoding="utf-8") as handle:
                runs = (yaml.safe_load(handle) or {}).get("runs") or {}
            if runs.get("using") != "composite":
                findings.append(f"{swhere}: local action {uses} is not composite ({runs.get('using')})")
                continue
            scan_steps(root, runs.get("steps"), senv, f"{os.path.relpath(action, root)} (from {where})", root, seen, findings, depth + 1)


def scan_job(root, path, doc, name, job, findings):
    where = f"{os.path.relpath(path, root)}: job '{name}'"
    seen = set()
    container = job.get("container")
    image = container.get("image") if isinstance(container, dict) else container
    if image and not DIGEST.search(str(image)):
        findings.append(f"{where}: container image {image!r} not pinned by @sha256 digest")
    env = {**env_of(doc, f"{os.path.relpath(path, root)}: workflow", findings), **env_of(job, where, findings)}
    for var in ("NODE_OPTIONS", "PYTHONSTARTUP", "PYTHONPATH"):
        if var in env and (var != "NODE_OPTIONS" or LOADS.search(" " + str(env[var]))):
            findings.append(f"{where}: env {var} loads code the check does not follow")
    cwd = root
    for label, defaults in (("workflow defaults.run", doc.get("defaults")), ("defaults.run", job.get("defaults"))):
        run = (defaults or {}).get("run") or {}
        if run.get("shell") and not plain_shell(run["shell"]):
            scan_text(root, str(run["shell"]), env, f"{where} {label}.shell", root, None, seen, findings)
            if not re.match(r"^(?:bash|sh)(?:\s|$)", str(run["shell"])):
                findings.append(f"{where}: {label}.shell {run['shell']!r} is not bash or sh, so the check cannot read run:")
        if run.get("working-directory"):
            wd = str(run["working-directory"])
            cwd = None if "$" in wd else os.path.join(root, wd)  # the job's value replaces the workflow's
    scan_steps(root, job.get("steps"), env, where, cwd, seen, findings)


def main(root, paths):
    findings = []
    for path in paths:
        with open(path, encoding="utf-8") as handle:
            doc = yaml.safe_load(handle) or {}
        triggers = doc.get("on", doc.get(True)) or {}
        reusable = "workflow_call" in (triggers if isinstance(triggers, (dict, list)) else [triggers])
        for name, job in (doc.get("jobs") or {}).items():
            if "permissions" in job:
                held = grants(job["permissions"])
            elif "permissions" in doc:
                held = grants(doc["permissions"])
            else:
                held = reusable
            if held:
                scan_job(root, path, doc, name, job, findings)
    for line in dict.fromkeys(findings):
        print(f"::error::{line}")
    if findings:
        print("An id-token job may run only allowlisted package-manager commands, digest-pinned "
              "containers with no environment, and scripts this check can follow (.github#209).")
        return 1
    print(f"OK no id-token job runs code fetched at run time ({len(paths)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
