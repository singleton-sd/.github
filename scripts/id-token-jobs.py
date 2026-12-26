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
   named in an id-token job other than as $RUNNER_TEMP, fails, and so does a
   $RUNNER_TEMP mount in a job where any step, script or code the check reads
   makes a symlink (ln -s, cp -s, os.symlink, fs.symlink*). It reads text,
   not the filesystem: a symlink made by code it does not read is not seen.
   Other docker subcommands fail unless they only read or stop containers
   (pull, logs, rm, stop, kill, ps, inspect, wait, version, info, images);
   podman, nerdctl, docker-compose and buildah fail. A container action fails (docker://, or a local
   action that is not composite: it gets the OIDC request variables), and
   so does a job container: without a digest.
3. Other fetches: pip install, pipx run, uvx, uv tool run, go install|run
   x@v, gem|cargo install, curl|wget piped (at any later pipe stage, also
   through sudo or env) to a shell or an interpreter reading its stdin.
4. A script or local action the check cannot resolve to a file in this
   repository is an error, not a pass: a ./, ../, node_modules/ or absolute
   script path in command position (also after ( ` { $( and if/then/do), a
   dir/file.sh (.bash, .js, .ts, .py, ...), node with a file other than
   .js/.mjs/.cjs/.ts/.mts/.cts, and python with a file other than .py. Any
   other bare dir/file or $GITHUB_WORKSPACE path is followed when it names a
   file here (else it is text or a tool an allowlisted install put there).
   A file is read as the command that runs it reads it: bash, sh and source
   as shell, node and python as code, and a file run directly by its #! line
   (shell when it has none); a #! naming another interpreter (bun, deno,
   ruby, ...), loading code (--require) or passing shell options the check
   does not follow (--rcfile) fails. Each call to a local composite action,
   and each env: a shell file is read with, is read again. eval and sh -c
   read what an env: value holds, and fail when what they evaluate holds a
   $VAR, $( or backtick the check cannot read. A $VAR (quoted when env:
   names it), $( or backtick as the command word fails, and so does a ${{ }}
   in command position. Here-doc bodies (unless piped to or read by a shell)
   and multi-line arrays are data. Command position also follows sudo and
   env with their options, command, nice, stdbuf, xargs, find -exec and a
   case arm; tsx, ts-node and deno run read their file as node code, and an
   npm:, jsr: or URL import in node code fails. echo "NAME=value" >>
   "$GITHUB_ENV" gives later steps NAME (other writes are not read). So are a node/python call with an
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
# Also sudo/env options (sudo -u root, env -i), command, nice, stdbuf, xargs and their options.
OPTS = r"(?:\s+-\w*[ugCDhpUrtn](?:\s+[^\s-]\S*)|\s+--?[\w-]+(?:=\S*)?)*"
PREFIX = (
    r"(?:(?:if|while|until|!|time|exec|nohup|timeout\s+\S+|[A-Za-z_][A-Za-z0-9_]*=\S*"
    r"|(?:sudo|env|command|nice|stdbuf|xargs)" + OPTS + r")\s+)*"
)
# A case arm (x) ./run;;) and find -exec/-execdir/-ok also start a command.
CMD_START = r"(?:^|[;&|(`]|(?<!\$)\{|\bthen|\bdo|\belse|^\s*[^\s()]+\)|\s-(?:exec|execdir|ok|okdir))\s*" + PREFIX
CALL = re.compile(CMD_START + r"(bash|sh|source|\.|node|python3?|tsx|ts-node|deno\s+run)((?:\s+-\S+)*)\s+(\"(?:\$\([^)]*\)|[^\"])*\"|\S+)")
LOADS = re.compile(r"(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|-m)(?:[\s=]|$)")
# Any relative path in command position (`./scripts/setup`, `node_modules/.bin/tool`, `x/y.cjs`).
# A path in command position. ./x, ../x and node_modules/x must resolve; a bare dir/file or a
# workspace path is followed only when it names a file here (a list item, or a tool an allowlisted
# npm ci installed).
NODE_EXT = (".mjs", ".js", ".cjs", ".ts", ".mts", ".cts")
WORKSPACE = r"(?:\$\{?GITHUB_WORKSPACE\}?/|\$\{\{\s*github\.workspace\s*\}\}/)"
DIRECT = re.compile(CMD_START + r"((?:\./|\.\./|node_modules/|/|" + WORKSPACE + r")[\w./-]*[\w.-]|(?:[\w.-]+/)+[\w.-]+)(?=[\s;&|)`}]|$)")
SCRIPT_EXT = (".sh", ".bash") + NODE_EXT + (".py",)
EXPR_CMD = re.compile(CMD_START + r"\$\{\{")
# An unquoted $VAR as the command word (word-splitting runs what it holds).
VAR_WORD = r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"  # "$@" in a wrapper runs the script's own args: not here
VAR_CMD = re.compile(CMD_START + VAR_WORD + r"(?=[\s;&|)`}]|$)")  # read on clean() lines
SUBST_CMD = re.compile(CMD_START + r"(?:\$\(|`)")  # read on clean() lines
# A quoted word as the command: only at a plain command start (quotes kept, so no ( or { inside a string).
QUOTED_START = r"(?:^|[;&|]|\bthen|\bdo|\belse)\s*(?:(?:sudo|exec|env|time|nohup|!)\s+)*\""
QUOTED_CMD = re.compile(QUOTED_START + r"(?:\$\{\{|\$\(|" + VAR_WORD + r"\"(?=[\s;&|]|$))")
SH_BARE = re.compile(r"(?:\beval|\b(?:bash|sh)\b(?:\s+-[^\sc]\S*)*\s+-[a-z]*c[a-z]*)\s+(\$\(|`|\$\{?([A-Za-z_]\w*|[0-9@*])\}?)")
HEREDOC_ANY = re.compile(r"^([^\n]*?)<<-?\s*['\"]?(\w+)['\"]?([^\n]*)\n(.*?)\n\s*\2\s*$", re.S | re.M)
SHEBANG_SHELL = re.compile(r"^#!\s*\S*?(?:/env\s+)?\S*\b(?:bash|sh|dash)\b")
INLINE = re.compile(r"\b(python3?|node)\b(?:\s+(?!-[cep]\s|--eval\s|--print\s)-\S+)*\s+(?:-[cep]|--eval|--print)\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
SH_INLINE = re.compile(r"(?:\b(?:bash|sh)\b(?:\s+-[^\sc]\S*)*\s+-[a-z]*c[a-z]*|\beval)\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
HEREDOC = re.compile(r"\b(python3?|node)\b[^\n]*<<-?\s*['\"]?(\w+)['\"]?[^\n]*\n(.*?)\n\s*\2\s*$", re.S | re.M)
JS_EXEC = re.compile(
    r"\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|getExecOutput|execa|execaSync|execaNode"
    r"|execaCommand|execaCommandSync|run|sh|system|Popen|check_output|check_call|call)"
    r"\s*\(\s*\[?\s*['\"`]([^'\"`\s]+)['\"`\s]*(?:,\s*\[?\s*['\"`]([\w-]+))?"
)
SHELLS = {"sh", "bash", "zsh", "env", "dash"}
INTERPRETERS = RUNS_STDIN | {"tsx", "ts-node", "pwsh", "powershell"}  # run a file or inline code the call names
SEGMENT_END = re.compile(r"[;&|)`]")
NPM_CI_OK = {"--ignore-scripts", "--no-audit", "--no-fund"}
LOCAL_LOAD = re.compile(r"\b(?:require|import)\s*\(\s*(?![`'\"][\w@][\w@/.:-]*[`'\"]\s*\))")  # anything but a package name
# A backslash-escaped character outside quotes comes first, so `It\'s` opens no quote.
# Making a symlink, in shell or code; with a $RUNNER_TEMP mount anywhere in the job it fails (read job-wide).
SYMLINK = re.compile(
    r"(?:^|[\s;&|(`'\"/])(?:ln\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic)|cp\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic-link))(?=\s|$)"
    r"|\bsymlink(?:Sync)?\s*\(|\bos\.symlink\s*\(|\.symlink_to\s*\(",
    re.M,
)
TEMP_MOUNT = re.compile(r"(?:-v|--volume|--mount)[\s=]+[\"']?[^\s\"']*\$\{?RUNNER_TEMP")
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
        if re.fullmatch(PMS, base) or base in SHELLS or base in INTERPRETERS or "/" in cmd:
            if not (base == "npm" and sub in ("view", "config") and "/" not in cmd):
                out.append(f"{lang} code runs {cmd} {sub or ''} outside the allowlist".rstrip())
    if lang == "node" and re.search(r"\b(?:fork|execaNode)\s*\(|(?:^|[\s=(,;])\$\s*(?:\([^)]*\))?\s*`|\bexeca\s*\([^)]*\)\s*`", code, re.M):
        out.append(f"{lang} code runs a script or command through fork, execaNode or an execa template; review and allowlist")
    if lang == "node" and re.search(r"""(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*["'`](?:npm:|jsr:|https?:)""", code):
        out.append(f"{lang} code imports a module from npm:, jsr: or a URL at run time")
    if lang == "node" and re.search(r"\bexec\.(?:exec|getExecOutput)\s*\(\s*(?![\[\s]*['\"][^'\"`$]*['\"])", code):
        out.append(f"{lang} code runs exec.exec or getExecOutput with a command the check cannot read")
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
                elif "RUNNER_TEMP" in src and SYMLINK.search(text):
                    bad.append(f"{name} {nxt} (the step makes a symlink under $RUNNER_TEMP)")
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


def mark(text, seen):
    """Note, job-wide, that something makes a symlink or mounts $RUNNER_TEMP."""
    if SYMLINK.search(text):
        seen.add(("symlink",))
    if TEMP_MOUNT.search(text):
        seen.add(("mount",))


def scan_text(root, text, env, where, cwd, script_dir, seen, findings):
    mark(text, seen)
    for m in INLINE.finditer(text):
        code = m.group(3) if m.group(3) is not None else m.group(4).replace('\\"', '"')
        for problem in code_problems(m.group(1), code):
            findings.append(f"{where}: {problem}")

    evaluated = []
    for m in SH_INLINE.finditer(text):
        code = m.group(2) if m.group(2) is not None else m.group(3).replace('\\"', '"')
        evaluated.append(expand(code, env) if m.group(2) is None else code)  # eval "$CMD": read what CMD holds
    for m in SH_BARE.finditer(text):  # eval $CMD, bash -c $CMD
        evaluated.append(m.group(1) if m.group(2) is None else str(env.get(m.group(2), m.group(1))))
    for code in evaluated:
        if "${{" in code or "`" in code or "$(" in code or re.search(r"(?:^|[\s;&|(])\"?\$\{?(?:[A-Za-z_]|[0-9@*])", code):
            findings.append(f"{where}: evaluates {code.strip()!r}, which the check cannot read")
            continue
        scan_text(root, code, env, f"{where} (sh -c)", cwd, script_dir, seen, findings)

    def cut(m):
        for problem in code_problems(m.group(1), m.group(3)):
            findings.append(f"{where}: {problem}")
        return m.group(0).split("\n", 1)[0] + "\n" + m.group(2)

    text = HEREDOC.sub(cut, text)
    # Here-doc bodies are data, except one fed to a shell (bash <<EOF), for the command-position checks.
    # A multi-line array (FILES=( … )) holds words, not commands.
    text_arrays = re.sub(r"^(\s*[A-Za-z_]\w*\+?=\()[^()]*\n[^()]*\)", r"\1)", text, flags=re.M)
    to_shell = r"(?:^|[\s;&|(])(?:bash|sh|zsh|dash|source|\.)\s*(?:-\S+\s*)*"
    commands = HEREDOC_ANY.sub(
        lambda m: m.group(0)
        if re.search(to_shell + "$", m.group(1)) or re.search(r"\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|source|\.)(?:\s|$)", m.group(3))
        else m.group(1) + " " + m.group(3),
        text_arrays,
    )
    for line in clean(commands):
        if EXPR_CMD.search(line):
            findings.append(f"{where}: runs an expression the check cannot read ({line.strip()!r})")
    def run_var(name, word, quoted):
        value = env.get(name)
        if value is not None and "${{" not in str(value) and "$" not in re.sub(WORKSPACE, "", str(value)):
            scan_text(root, str(value), env, f"{where} (${name})", cwd, script_dir, seen, findings)
        elif not quoted or value is not None:
            # unquoted: word-split into a command; quoted: env: names it but the check cannot read it
            findings.append(f"{where}: runs {word.strip()!r}, a command the check cannot read")

    def keep_var(m):  # quoted text masked, but a quoted "$VAR" stays as it is
        q = m.group(0)
        return q if q[0] == "\\" or re.fullmatch(r'"' + VAR_WORD + '"', q) else "_q_"

    marked = [re.sub(r"(^|\s)#(\s.*)?$", "", QUOTED.sub(keep_var, line)) for line in lines(commands)]
    for line in marked:
        if SUBST_CMD.search(line):
            findings.append(f"{where}: runs the output of a command substitution ({line.strip()!r}), which the check cannot read")
        for v in VAR_CMD.finditer(line):
            run_var(v.group(1) or v.group(2), v.group(0), False)
    for line in marked + [x for x in lines(commands) if "${{" in x]:
        for q in QUOTED_CMD.finditer(line):
            if q.group(1) or q.group(2):
                run_var(q.group(1) or q.group(2), q.group(0), True)
            else:
                findings.append(f"{where}: runs {q.group(0).strip()!r}…, which the check cannot read")
    dir_vars = SCRIPT_DIR_VAR.findall(text) if script_dir else []
    for problem in shell_problems(text, env):
        findings.append(f"{where}: {problem}")
    # A path in command position, read with quoted messages dropped.
    targets = [("run", m.group(1)) for line in clean(commands) for m in DIRECT.finditer(line)]
    for line in lines(text):
        for m in CALL.finditer(line):
            runner, opts, target = m.group(1), m.group(2), m.group(3)
            if runner in ("tsx", "ts-node") or runner.startswith("deno"):
                runner = "node"  # runs a JS/TS file; deno's npm:/jsr:/URL imports are refused in code_problems
            inline = r"(^|\s)(-[cep]|--eval|--print)(\s|$)" if runner == "node" else r"(^|\s)-[a-z]*c[a-z]*(\s|$)"
            if target in ("-", "-c", "-e", "-p") or re.search(inline, opts) or target.startswith(("'", "-")):
                continue  # inline code: read above
            if runner.startswith(("node", "python")) and LOADS.search(opts + " " + target):
                findings.append(f"{where}: runs {runner}{opts} {target}, which loads code the check does not follow")
                continue
            if runner == "." and target in ("==", "="):
                continue
            targets.append((runner, target))
    for runner, target in targets:
        path = resolve(root, target, cwd, script_dir, dir_vars)
        if path is not None and runner == "node" and not path.endswith(NODE_EXT):
            findings.append(f"{where}: runs node {target}, a file type the check does not model")
        elif path is not None and runner.startswith("python") and not path.endswith(".py"):
            findings.append(f"{where}: runs {runner} {target}, a file type the check does not model")
        elif path is None and runner == "run" and target.startswith("/") and not target.endswith(SCRIPT_EXT):
            continue  # a system tool (/usr/bin/env, /bin/ln)
        elif path is None and runner == "run" and not re.match(r"\.{0,2}/|node_modules/", target) and not target.endswith(SCRIPT_EXT):
            continue  # a bare dir/file or workspace path that names no file here: text or an installed tool
        elif path is None:
            findings.append(f"{where}: runs {runner} {target}, which the check cannot resolve to a file in this repository")
        else:
            scan_file(root, path, env, cwd, seen, findings, runner)


def scan_file(root, path, env, cwd, seen, findings, runner="bash"):
    """Read a file as the command that runs it would: bash/sh/source as shell, node and python as
    code, and a file run directly by its #! line (shell when it has none)."""
    rel = os.path.relpath(path, root)
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    first = text.split("\n", 1)[0] if text.startswith("#!") else ""
    if runner.startswith("python"):
        lang = "python"
    elif runner == "node":
        lang = "node"
    elif runner != "run" or not first or SHEBANG_SHELL.match(first):
        lang = "shell"
    elif re.search(r"\b(?:node|tsx|ts-node)\b", first):
        lang = "node"
    elif re.search(r"\bpython", first):
        lang = "python"
    else:
        findings.append(f"{rel}: its #! line ({first!r}) names an interpreter the check does not model")
        return
    if first and runner == "run":
        args = re.sub(r"^#!\s*\S+(?:\s+-S)?(?:\s+(?:env\b|-S))*\s*", "", first)  # what follows the interpreter
        shell_args = re.sub(r"^\S*/", "", args) if lang == "shell" else ""
        if lang != "shell" and LOADS.search(" " + args):
            findings.append(f"{rel}: its #! line ({first!r}) loads code the check does not follow")
            return
        if lang == "shell" and len(shell_args.split()) > 1 and not plain_shell(shell_args):
            findings.append(f"{rel}: its #! line ({first!r}) passes shell options the check does not follow")
            return
    # A shell file reads env: (eval "$CMD", $VAR), so each env is read again.
    key = (path, lang, tuple(sorted((str(k), str(v)) for k, v in env.items())) if lang == "shell" else ())
    if key in seen:
        return
    seen.add(key)
    if lang != "shell":
        mark(text, seen)
        findings.extend(f"{rel}: {p}" for p in code_problems(lang, text))
    else:
        scan_text(root, text, env, rel, cwd, os.path.dirname(path), seen, findings)


def with_inputs(steps, given, action, where, findings):
    """The composite's steps with ${{ inputs.NAME }} replaced by the caller's with: value or the default."""
    with open(action, encoding="utf-8") as handle:
        declared = (yaml.safe_load(handle) or {}).get("inputs") or {}
    if not isinstance(declared, dict):
        findings.append(f"{where}: inputs: of {action} is not a map, so the check cannot read its defaults")
        declared = {}
    values = {str(k).lower(): "" if (v or {}).get("default") is None else str(v["default"]) for k, v in declared.items() if isinstance(v, dict) or v is None}
    if isinstance(given, dict):
        values.update({str(k).lower(): "" if v is None else str(v) for k, v in given.items()})

    def sub(value):
        if isinstance(value, str):
            return re.sub(r"\$\{\{\s*inputs\.([\w-]+)\s*\}\}", lambda m: values.get(m.group(1).lower(), m.group(0)), value)
        if isinstance(value, dict):
            return {k: sub(v) for k, v in value.items()}
        if isinstance(value, list):
            return [sub(v) for v in value]
        return value

    return sub(steps or [])


# echo "NAME=value" >> "$GITHUB_ENV": later steps of the job get NAME.
ENV_WRITE = re.compile(r"""\becho\s+(["']?)([A-Za-z_]\w*)=(.*?)\1\s*>>\s*["']?\$\{?GITHUB_ENV\}?["']?""")


def scan_steps(root, steps, env, where, cwd, seen, findings, depth=0, written=None):
    written = {} if written is None else written  # shared with composites: what earlier steps wrote to $GITHUB_ENV
    for index, step in enumerate(steps or []):
        label = step.get("name") or step.get("uses") or f"step {index + 1}"
        swhere = f"{where} step '{label}'"
        own = env_of(step, swhere, findings)
        senv = {**env, **written, **own}
        for var in ("NODE_OPTIONS", "PYTHONSTARTUP", "PYTHONPATH"):
            if var in {**written, **own} and (var != "NODE_OPTIONS" or LOADS.search(" " + str({**written, **own}[var]))):
                findings.append(f"{swhere}: env {var} loads code the check does not follow")
        scwd = os.path.join(root, str(step["working-directory"])) if step.get("working-directory") else cwd
        if scwd and "$" in scwd:
            scwd = None  # outside the repo: a relative script path there cannot be resolved
        uses = str(step.get("uses") or "")
        if uses.startswith("docker://"):
            findings.append(f"{swhere}: uses a container action ({uses}), which gets the OIDC request variables")
        if re.match(r"^actions/github-script@", uses):
            script = str((step.get("with") or {}).get("script") or "")
            mark(script, seen)
            for problem in code_problems("node", script):
                findings.append(f"{swhere}: {problem}")
            if LOCAL_LOAD.search(script):
                findings.append(f"{swhere}: github-script loads local code, which the check does not follow")
        if step.get("shell") and not re.match(r"^(?:bash|sh)(?:\s|$)", str(step["shell"])):
            findings.append(f"{swhere}: shell {step['shell']!r} is not bash or sh, so the check cannot read its run:")
        for key in ("run", "shell"):
            if step.get(key) and not (key == "shell" and plain_shell(step[key])):
                scan_text(root, str(step[key]), senv, f"{swhere} ({key})", scwd, None, seen, findings)
        for m in ENV_WRITE.finditer(str(step.get("run") or "")):
            written[m.group(2)] = m.group(3)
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
            # No dedupe: each call is read with its own with: values (depth stops recursion).
            with open(action, encoding="utf-8") as handle:
                runs = (yaml.safe_load(handle) or {}).get("runs") or {}
            if runs.get("using") != "composite":
                findings.append(f"{swhere}: local action {uses} is not composite ({runs.get('using')})")
                continue
            scan_steps(root, with_inputs(runs.get("steps"), step.get("with"), action, swhere, findings), senv, f"{os.path.relpath(action, root)} (from {where})", root, seen, findings, depth + 1, written)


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
    if ("symlink",) in seen and ("mount",) in seen:
        findings.append(f"{where}: mounts $RUNNER_TEMP into a container and makes a symlink (in a step, script or code it runs)")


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
