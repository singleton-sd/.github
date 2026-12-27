#!/usr/bin/env python3
"""Fail if a job that may mint an OIDC token runs anything but allowlisted commands.

.github#209, .github#276. A job holds id-token: write when its own permissions grant it, when it sets
none and the workflow's do, or when it sets none in a reusable workflow that sets none (it inherits the
caller's). For each such job this reads every step's run: (and the in-repo scripts, sourced files, node
and python files and local composite actions it runs) with a strict bash reader, and fails closed:

1. Reading. Shell the reader cannot read exactly fails: a backtick, ${!name}, an unclosed quote, time,
   coproc, select, a function body that is not { … }. $( ), <( ), >( ), $(( )) and here-doc text that
   expands are read as commands too.
2. Command words. Every command must be a literal word: a builtin or tool on the allowlist below, a
   function the same text (or a file it sources) defines, or a path to a file in this repository. A
   variable, $( ), glob or partly expanded word in command position fails; so does "$@" outside a
   function or script (a function or script that runs its arguments has each call's arguments read as a
   command). Paths may start with $GITHUB_WORKSPACE/, ${{ github.workspace }}/, .github-workflows-src/
   or the script's own directory ($(dirname "$0")/, SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)").
3. The allowlist. Builtins that run nothing (echo, printf, test, read, set, export, local, …) and tools
   that only read or write data (grep, jq, sed, awk, cat, cp, curl, tar, git, gh, az, docker, …), with
   these rules: eval, exec CMD, command CMD (command -v passes), xargs, env CMD, sudo, timeout, nohup and
   any interpreter but bash/sh, node and python3 fail. bash/sh run a repo file (or a quoted here-doc) with
   only -e/-u/-x/-o options; node runs a .js/.mjs/.cjs file and python3 a .py file (or a quoted here-doc
   on `-`) with a few plain options; their code may not start a package manager, shell or path, import a
   local file that is not here, or name $GITHUB_ENV/$GITHUB_PATH (scripts/app-config-apply.mjs is
   reviewed). trap takes a literal string, read as commands. sed scripts with e/w/r commands, awk
   programs with system(), getline or pipes, find -exec, git subcommands and -c/config settings that run
   commands (alias.*, core.hooksPath, credential helpers, …), gh extension/alias, az extension add and
   az config set, curl --config fail. npm runs only:
     npm ci --ignore-scripts [--no-audit] [--no-fund] [--prefix DIR]
     npm --version | npm config get KEY | npm view ARGS...
     npm pack|publish ARGS... with an exact --ignore-scripts token
   and docker only reads or stops containers, or runs one pinned by @sha256:<64 hex> with no
   ACTIONS_ID_TOKEN or docker.sock and only -d, --rm, --init, -i, -t, --read-only, --name, -p, --pull,
   -w, --network (not host, container: or a variable) and -v SRC:DST:ro where SRC is ${RUNNER_TEMP}/path
   or a named volume. A $RUNNER_TEMP mount fails when the job makes a symlink (ln -s, cp -a/-r of a path
   that is not a literal repo path without links, mv, tar x, unzip, os.symlink, fs.symlink*). A
   <dir>/node_modules/.bin/<name> runs only after npm ci --ignore-scripts --prefix <dir> in the job, with
   <dir>/package-lock.json committed.
4. Writes, with no ordering. A write (>, >>, tee, cp/mv/install/ln, sed -i, curl -o/-O, wget, tar x,
   unzip, git checkout/reset/pull/… or clone, gh … download, az … download; download-artifact, cache and a
   checkout of another repository or ref) lands outside (the runner's temp dir, /tmp, $GITHUB_OUTPUT,
   $GITHUB_STEP_SUMMARY, a variable set only to one of those or to $(mktemp …)), or in the workspace.
   Any repo file the job runs or reads as code fails when any step of the job may write it, its
   directory, or the whole workspace (a write the check cannot place counts as the whole workspace).
   Writes into .git, PATH directories, ~/.local/bin, shell rc files, ~/.gitconfig, ~/.npmrc or any other
   absolute path fail.
5. Environment. $GITHUB_ENV is read only as echo or printf "NAME=…" >> "$GITHUB_ENV" (one line); any
   other write, and any write to $GITHUB_PATH, fails. Names that change what commands load or run
   (PATH, BASH_ENV, LD_*, NODE_OPTIONS, PYTHON*, GIT_CONFIG*, npm_config_*, …) fail in env:, in
   $GITHUB_ENV, in export and in NAME=value.
6. Steps. A remote action must be pinned to a 40-hex commit SHA; a container action (docker://) or a
   local action that is not composite fails; a job container needs a digest; shell: and defaults.run.shell
   must be plain bash or sh; github-script code follows rule 3 and may not load local code.

It guards against mistakes, not against someone who can edit this check. When it refuses something
safe, move the logic into a repo script in an allowed shape, or extend the allowlist in review.

Usage: id-token-jobs.py <repo root> <workflow file>...  Exit 1 on a finding.
"""
import os
import re
import shlex
import sys

import yaml

PMS = r"npm|pnpm|yarn|bun|npx|bunx|pnpx|corepack"
OTHER_FETCH = re.compile(
    r"\b(?:uv\s+)?pip3?\s+install\b|\bpython3?\s+-m\s+pip\s+install\b|\bpipx\s+run\b"
    r"|\buvx\s|\buv\s+tool\s+run\b|\bgo\s+(?:install|run)\s+\S+@|\b(?:gem|cargo)\s+install\b"

)
RUNS_STDIN = {"sh", "bash", "zsh", "dash", "ksh", "ash", "python", "python3", "node", "perl", "ruby", "php", "bun", "deno"}
WRAPPERS = {"sudo", "env", "command", "nice", "stdbuf", "xargs", "timeout", "nohup", "exec", "setsid", "ionice", "doas"}
JS_EXEC = re.compile(
    r"\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork|getExecOutput|execa|execaSync|execaNode"
    r"|execaCommand|execaCommandSync|run|sh|system|Popen|check_output|check_call|call)"
    r"\s*\(\s*\[?\s*['\"`]([^'\"`\s]+)['\"`\s]*(?:,\s*\[?\s*['\"`]([\w-]+))?"
)
SHELLS = {"sh", "bash", "zsh", "env", "dash"}
INTERPRETERS = RUNS_STDIN | {"tsx", "ts-node", "pwsh", "powershell", "nodejs"} | WRAPPERS  # run a file or inline code the call names
SEGMENT_END = re.compile(r"[;&|)`]")
NPM_CI_OK = {"--ignore-scripts", "--no-audit", "--no-fund"}
LOCAL_LOAD = re.compile(r"\b(?:require|import)\s*\(\s*(?![`'\"][\w@][\w@/.:-]*[`'\"]\s*\))")  # anything but a package name
DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")
RUN_FLAGS = {"-d", "--detach", "--rm", "--init", "-i", "-t", "-it", "--interactive", "--tty", "--read-only"}
RUN_VALUES = {"--name", "-p", "--publish", "--pull", "-w", "--workdir", "--network", "--net", "-v", "--volume"}
GLOBAL_VALUES = {"-H", "--host", "--context", "-c", "-l", "--log-level", "--config"}
MOUNT_SRC = re.compile(r"(?:\$\{RUNNER_TEMP\}|\$RUNNER_TEMP)(?:/[\w.-]+)*|[A-Za-z0-9][\w.-]*")
SYMLINK = re.compile(
    r"(?:^|[\s;&|(`'\"/])(?:ln\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic)|cp\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic-link)"
    r"|tar\s+-?\w*x\w*|unzip|mount\s+(?:[^;&|\n]*\s)?(?:--bind|--rbind|-\w*B))(?=\s|$)"
    r"|\bsymlink(?:Sync)?\s*\(|\bos\.symlink\s*\(|\.symlink_to\s*\(",
    re.M,
)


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


def code_problems(lang, code, github_script=False, reviewed_exec=False):
    """python3/node code: a subprocess of a package manager, shell or path."""
    out = []
    for m in JS_EXEC.finditer(code):
        cmd, sub = m.group(1), m.group(2)
        base = cmd.rsplit("/", 1)[-1]
        if re.fullmatch(PMS, base) or base in SHELLS or base in INTERPRETERS or re.fullmatch(r"python[\d.]*", base) or "/" in cmd:
            if not (base == "npm" and sub in ("view", "config") and "/" not in cmd):
                out.append(f"{lang} code runs {cmd} {sub or ''} outside the allowlist".rstrip())
    if lang == "node" and re.search(r"\b(?:fork|execaNode)\s*\(|(?:^|[\s=(,;])\$\s*(?:\([^)]*\))?\s*`|\bexeca\s*\([^)]*\)\s*`", code, re.M):
        out.append(f"{lang} code runs a script or command through fork, execaNode or an execa template; review and allowlist")
    if lang == "node" and re.search(r"""(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*["'`](?:npm:|jsr:|https?:)""", code):
        out.append(f"{lang} code imports a module from npm:, jsr: or a URL at run time")
    # github-script's exec global: only exec.exec / exec.getExecOutput called directly with one literal command
    # string is read; any other use of it (destructured, aliased, exec?.exec, a built string) and any load of
    # @actions/exec fails.
    uses_exec = [m for m in re.finditer(r"(?<![\w.$'\"`])exec\b(?!\s*\()", code)]
    plain = r"""\.(?:exec|getExecOutput)\s*\(\s*(['"])[^'"`$\\]*\1\s*[,)]"""
    if lang == "node" and (
        github_script and any(not re.match(plain, code[m.end():]) for m in uses_exec)
        or re.search(r"""(?:require\s*\(|from|import\s*\()\s*['"]@actions/exec['"]""", code)
    ):
        out.append(f"{lang} code runs exec.exec or getExecOutput with a command the check cannot read")
    if OTHER_FETCH.search(code) or (lang.startswith("python") and re.search(r"\bos\.(?:system|exec\w*|spawn\w*|popen)\b", code)):
        out.append(f"{lang} code may fetch or run code; review and allowlist")
    # .github#276: code built or run at run time, and names read at run time
    if lang == "node" and re.search(r"\beval\s*\(|\bFunction\s*\(|['\"](?:node:)?vm['\"]|\bimport\s*\(\s*[^'\"`\s]", code):
        out.append(f"{lang} code runs code it builds at run time (eval, Function, vm or a computed import)")
    if lang.startswith("python") and re.search(r"(?<![\w.])(?:eval|exec|compile|__import__)\s*\(|\b(?:importlib|runpy|code)\.\w+\s*\(|\bimport\s+(?:runpy|code)\b", code):
        out.append(f"{lang} code runs code it builds at run time (eval, exec, compile, importlib or runpy)")
    if not reviewed_exec:
        # RegExp#exec is a method (.exec); child_process loaded whole (a namespace or default import, or
        # require() kept in a variable) hides its calls, so only named imports are read
        if lang == "node" and re.search(r"""(?:(?<!\.)\bexec|\b(?:execSync|execFile|execFileSync|spawn|spawnSync|fork))\s*\(\s*(?!['"][^'"`$\\]*['"]\s*[,)])""", code):
            out.append(f"{lang} code starts a process with a command that is not one string literal")
        if lang == "node" and re.search(r"""import\s+(?:\*\s+as\s+\w+|\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"](?:node:)?child_process['"]|require\s*\(\s*['"](?:node:)?child_process['"]\s*\)\s*(?![.\w])""", code) and not re.search(r"""(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\(\s*['"](?:node:)?child_process""", code):
            out.append(f"{lang} code loads child_process whole, so the check cannot read which process it starts")
        if lang.startswith("python") and re.search(r"""\bsubprocess\.\w+\s*\(\s*(?!\[\s*['"][^'"{}]*['"]|['"][^'"{}]*['"])|\bshell\s*=\s*True""", code):
            out.append(f"{lang} code starts a process with a command that is not literal, or with shell=True")
    if re.search(r"""\bprocess\.env\s*\[\s*(?!['"]\w+['"]\s*\])|\benviron\s*\[\s*(?!['"]\w+['"]\s*\])|\b(?:environ\.get|getenv)\s*\(\s*(?!['"]\w+['"])""", code):
        out.append(f"{lang} code reads an environment variable whose name it builds at run time")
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


def expand(value, env):
    return re.sub(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", lambda m: str(env.get(m.group(1), m.group(0))), value)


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


def shebang(first):
    """The interpreter's base name and its args: #!/usr/bin/env -S npx tsx is ("npx", ["tsx"]).
    An interpreter outside /bin, /usr/bin and /usr/local/bin, an env option other than -S and -i,
    or a PATH= assignment gives "" (not modelled)."""
    words = first[2:].split()
    if not words or not re.fullmatch(r"/(?:usr/(?:local/)?)?bin/[\w.+-]+", words[0]):
        return "", []
    if os.path.basename(words[0]) == "env":
        words = words[1:]
        while words and (words[0].startswith("-") or re.match(r"\w+=", words[0])):
            w = words.pop(0)
            if w.startswith("--split-string="):
                words.insert(0, w.split("=", 1)[1])
            elif not (re.fullmatch(r"-[iS]+", w) or w == "--ignore-environment"):  # also any NAME=value (PATH, NODE_OPTIONS, BASH_ENV)
                return "", []
        if not words or "/" in words[0]:
            return "", []
    return os.path.basename(words[0]), words[1:]


RUNS_ARGS = ('"$@"', '"${@}"', "$@")
SYMLINK_CODE = re.compile(r"\bsymlink(?:Sync)?\s*\(|\bos\.symlink\s*\(|\.symlink_to\s*\(")
CODE_ENV = re.compile(r"GITHUB_ENV|GITHUB_PATH|\bexportVariable\b|\baddPath\b")
LOCAL_IMPORT = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}/[^"']+)["']""", re.M)

class Unreadable(Exception):
    pass


class Word:
    """One shell word. lit is its value when it has no expansion at all (quotes removed), else None.
    subs holds the text of each $( ), <( ) and >( ) in it (each runs as commands). glob is True for an
    unquoted * ? [ or a brace list."""

    __slots__ = ("raw", "lit", "subs", "glob", "quoted")

    def __init__(self, raw, lit, subs, glob, quoted):
        self.raw, self.lit, self.subs, self.glob, self.quoted = raw, lit, subs, glob, quoted

    def __repr__(self):
        return f"Word({self.raw!r})"


OPS = sorted(
    [";;&", ";;", ";&", "&&", "||", "|&", "&>>", "&>", ">>", "<<<", "<<-", "<<", "<>", ">&", "<&", ">|", ">", "<", "|", "&", ";", "(", ")"],
    key=len, reverse=True,
)
REDIRECTS = {">", ">>", ">|", "<", "<>", "<<", "<<-", "<<<", ">&", "<&", "&>", "&>>"}
META = set(" \t\n;&|()<>")
# words after which the next word is in command position
LEADS = {"then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "time"}


def _skip_single(s, i):
    j = s.find("'", i)
    if j < 0:
        raise Unreadable("an unclosed single quote")
    return j


def _ansi(s, i):
    """$'...' from just after the opening quote: the index of the closing quote."""
    while i < len(s):
        if s[i] == "\\":
            i += 2
            continue
        if s[i] == "'":
            return i
        i += 1
    raise Unreadable("an unclosed $'…' quote")


def _dollar(s, i, subs, in_dq=False):
    """An expansion at s[i] == '$'. Returns (index after it, True if it expands, False if a lone $).
    in_dq: inside "…", where $' and $" are a plain $."""
    n = len(s)
    if i + 1 >= n:
        return i + 1, False
    c = s[i + 1]
    if in_dq and c in "'\"":
        return i + 1, False
    if s.startswith("$((", i):
        j = _arith_end(s, i + 3, subs)
        return j, True
    if c == "(":
        j = sub_end(s, i + 2)
        subs.append(s[i + 2:j])
        return j + 1, True
    if c == "{":
        return _brace_end(s, i + 2, subs), True
    if c == "'":
        return _ansi(s, i + 2) + 1, True
    if c == '"':
        _, j = _dq(s, i + 2, subs)
        return j, True
    m = re.match(r"[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-]", s[i + 1:])
    if m:
        return i + 1 + m.end(), True
    return i + 1, False


def _arith_end(s, i, subs):
    """$(( … )): the index after the closing )). Substitutions inside run."""
    depth = 0
    while i < len(s):
        c = s[i]
        if c == "`":
            raise Unreadable("a backtick")
        if c == "$":
            i, _ = _dollar(s, i, subs)
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            if depth == 0:
                if s.startswith("))", i):
                    return i + 2
                raise Unreadable("an arithmetic expansion the check cannot read")
            depth -= 1
        i += 1
    raise Unreadable("an unclosed $((")


def _brace_end(s, i, subs):
    """${ … } from just after ${: the index after the closing brace."""
    if i < len(s) and s[i] == "!" and not re.match(r"![A-Za-z_]\w*(?:\[[@*]\]|[@*])\}", s[i:]):
        raise Unreadable("an indirect ${!…} expansion")
    depth = 1
    while i < len(s):
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == "'":
            i = _skip_single(s, i + 1) + 1
            continue
        if c == '"':
            _, i = _dq(s, i + 1, subs)
            continue
        if c == "`":
            raise Unreadable("a backtick")
        if c == "$":
            i, _ = _dollar(s, i, subs)
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise Unreadable("an unclosed ${")


def _dq(s, i, subs):
    """A double-quoted string from just after the quote. Returns (literal value or None, index after it)."""
    out, literal = [], True
    while i < len(s):
        c = s[i]
        if c == '"':
            return ("".join(out) if literal else None), i + 1
        if c == "\\":
            nxt = s[i + 1:i + 2]
            if nxt == "\n":
                i += 2
                continue
            if nxt in ('"', "\\", "$", "`"):
                out.append(nxt)
                i += 2
                continue
            out.append(c)
            i += 1
            continue
        if c == "`":
            raise Unreadable("a backtick")
        if c == "$":
            j, expands = _dollar(s, i, subs, in_dq=True)
            if expands:
                literal = False
            else:
                out.append("$")
            i = j
            continue
        out.append(c)
        i += 1
    raise Unreadable("an unclosed double quote")


def expand_text(s):
    """The substitutions in here-doc text that expands (an unquoted delimiter): quotes are plain text."""
    subs, i = [], 0
    while i < len(s):
        c = s[i]
        if c == "\\":
            i += 2
            continue
        if c == "`":
            raise Unreadable("a backtick")
        if c == "$":
            i, _ = _dollar(s, i, subs)
            continue
        i += 1
    return subs


def sub_end(s, i):
    """The index of the ) closing a $( or <( that opened just before i (case arms inside are followed)."""
    _, j = lex(s, i, stop=True)
    return j


def scan_word(s, i, cond=False):
    """A word from s[i]. cond: inside [[ ]], where ( ) | < > & are part of words."""
    start, out, literal, subs, glob, quoted = i, [], True, [], False, False
    n = len(s)
    stops = set(" \t\n") if cond else META
    if not cond and s[i:i + 1] in ("<", ">") and s[i + 1:i + 2] == "(":  # <( … ) and >( … ) start a word
        j = sub_end(s, i + 2)
        subs.append(s[i + 2:j])
        literal = False
        i = j + 1
    while i < n and s[i] not in stops:
        c = s[i]
        if c == "\\":
            if s[i + 1:i + 2] == "\n":
                i += 2
                continue
            if i + 1 >= n:
                i += 1
                continue
            out.append(s[i + 1])
            quoted = True
            i += 2
            continue
        if c == "'":
            j = _skip_single(s, i + 1)
            out.append(s[i + 1:j])
            quoted = True
            i = j + 1
            continue
        if c == '"':
            val, i = _dq(s, i + 1, subs)
            quoted = True
            if val is None:
                literal = False
            else:
                out.append(val)
            continue
        if c == "`":
            raise Unreadable("a backtick")
        if c == "$":
            j, expands = _dollar(s, i, subs)
            if expands:
                literal = False
                if s[i + 1:i + 2] == "'":
                    quoted = True
            else:
                out.append("$")
            i = j
            continue
        if c in "<>" and s[i + 1:i + 2] == "(" and not cond:
            j = sub_end(s, i + 2)
            subs.append(s[i + 2:j])
            literal = False
            i = j + 1
            continue
        if c in "*?" or (c == "[" and "]" in s[i + 1:]  and not re.match(r"\[[\s=]", s[i:i + 2])) or (c == "{" and re.match(r"\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}", s[i:])):
            glob = True
        if c == "~" and i == start:
            literal = False
        out.append(c)
        i += 1
    return Word(s[start:i], "".join(out) if literal else None, subs, glob, quoted), i


def lex(s, i=0, stop=False):
    """Tokens of s from i: ("w", Word), ("op", text), ("nl", None), ("cond", [Word]), ("arith", subs) and
    ("redir", op, fd, Word, body) where body is (text, expands) for a here-doc. stop: end at the ) that
    closes a $( (returns its index)."""
    toks, n = [], len(s)
    cmdpos, depth, case_depth, pending = True, 0, 0, []
    case_state = []  # per open case: "word" (the subject), "in", "pattern" or "body"
    while i < n:
        c = s[i]
        if c in " \t":
            i += 1
            continue
        if c == "\\" and s[i + 1:i + 2] == "\n":
            i += 2
            continue
        if c == "#":
            j = s.find("\n", i)
            i = n if j < 0 else j
            continue
        if c == "\n":
            toks.append(("nl", None))
            i += 1
            for tok in pending:
                i = _heredoc(s, i, tok)
            pending = []
            cmdpos = True
            if case_state and case_state[-1] == "in":
                pass
            continue
        if cmdpos and s.startswith("[[", i) and (i + 2 >= n or s[i + 2] in " \t\n"):
            words, i = [], i + 2
            while True:
                while i < n and s[i] in " \t":
                    i += 1
                if s.startswith("\\\n", i):
                    i += 2
                    continue
                if i >= n:
                    raise Unreadable("an unclosed [[")
                if s[i] == "\n":
                    i += 1
                    continue
                if s.startswith("]]", i) and (i + 2 >= n or s[i + 2] in META):
                    i += 2
                    break
                w, i = scan_word(s, i, cond=True)
                words.append(w)
            toks.append(("cond", words))
            cmdpos = False
            continue
        after_for = bool(toks) and toks[-1][0] == "w" and toks[-1][1].lit == "for"
        if (cmdpos or after_for) and s.startswith("((", i):
            subs = []
            i = _arith_end(s, i + 2, subs)
            toks.append(("arith", subs))
            cmdpos = False
            continue
        if c in "<>" and s[i + 1:i + 2] == "(":
            w, i = scan_word(s, i)
            toks.append(("w", w))
            cmdpos = False
            continue
        m = re.match(r"[0-9]+(?=[<>])", s[i:])
        fd = None
        if m:
            fd, i = m.group(0), i + m.end()
            c = s[i]
        op = next((o for o in OPS if s.startswith(o, i)), None)
        if op:
            i += len(op)
            if op in REDIRECTS:
                while i < n and s[i] in " \t":
                    i += 1
                if i >= n or (s[i] in META and not (s[i] in "<>" and s[i + 1:i + 2] == "(")):
                    raise Unreadable(f"a {op} with nothing after it")
                w, i = scan_word(s, i)
                tok = ["redir", op, fd, w, None]
                toks.append(tok)
                if op in ("<<", "<<-"):
                    pending.append(tok)
                continue
            if fd is not None:
                raise Unreadable("a file descriptor before something other than a redirect")
            if stop and op == ")" and depth == 0 and not (case_state and case_state[-1] == "pattern"):
                return toks, i - 1
            if op == "(":
                depth += 1 if not (case_state and case_state[-1] == "pattern") else 0
            elif op == ")":
                if case_state and case_state[-1] == "pattern":
                    case_state[-1] = "body"
                elif depth:
                    depth -= 1
            elif op in (";;", ";&", ";;&") and case_state:
                case_state[-1] = "pattern"
            toks.append(("op", op))
            cmdpos = op not in (")",) or bool(case_state and case_state[-1] == "body")
            continue
        if fd is not None:
            raise Unreadable("a file descriptor the check cannot read")
        w, i = scan_word(s, i)
        toks.append(("w", w))
        lit = w.lit
        if case_state and case_state[-1] == "word":
            case_state[-1] = "in?"
            cmdpos = False
        elif case_state and case_state[-1] == "in?" and lit == "in":
            case_state[-1] = "pattern"
            cmdpos = False
        elif case_state and case_state[-1] == "pattern":
            if lit == "esac":
                case_state.pop()
                cmdpos = False
            else:
                cmdpos = False
        elif cmdpos and lit == "case":
            case_state.append("word")
            cmdpos = False
        elif cmdpos and lit == "esac" and case_state:
            case_state.pop()
            cmdpos = False
        else:
            cmdpos = cmdpos and lit in LEADS
    if stop:
        raise Unreadable("an unclosed $(")
    if pending:
        raise Unreadable("a here-doc with no body")
    return toks, i


def _heredoc(s, i, tok):
    """Read the body of a here-doc token from s[i] (the line after its command). Returns the index after it."""
    _, op, _, word, _ = tok
    if word.subs or (word.lit is None and not word.quoted):
        raise Unreadable("a here-doc delimiter the check cannot read")
    delim = word.lit if word.lit is not None else re.sub(r"[\"'\\]", "", word.raw)
    expands = not word.quoted
    lines, n = [], len(s)
    while i < n:
        j = s.find("\n", i)
        line = s[i:] if j < 0 else s[i:j]
        i = n if j < 0 else j + 1
        if (line.lstrip("\t") if op == "<<-" else line) == delim:
            tok[4] = ("\n".join(lines), expands)
            return i
        lines.append(line)
    tok[4] = ("\n".join(lines), expands)
    return i


class Simple:
    """A simple command: assignments (Words), words, redirects [(op, fd, Word, body)], and where it sits:
    depth inside ( ), loops and function bodies, and the function it belongs to."""

    __slots__ = ("assigns", "words", "redirs", "func", "in_loop", "in_sub", "after_close", "arrays", "wrapper", "in_cond", "sub_path")

    def __init__(self):
        self.assigns, self.words, self.redirs, self.arrays = [], [], [], []
        self.func, self.in_loop, self.in_sub, self.after_close = None, 0, 0, None
        self.wrapper = False
        self.in_cond = False
        self.sub_path = ()  # ids of the ( ) subshells it sits in, outermost first  # may not run, or runs in a subshell: inside if/case, after && or ||, in a pipe or &


ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=")
KEYWORDS = {"if", "then", "elif", "else", "fi", "while", "until", "do", "done", "for", "select", "case", "esac", "!", "{", "}", "in", "function", "time", "coproc"}


def parse(text):
    """Simple commands of text, plus the function names it defines: (commands, {name: runs_args}).
    Raises Unreadable for what the check does not read (coproc, time, select)."""
    toks, _ = lex(text)
    cmds, funcs = [], {}
    cur = Simple()
    cmdpos = True
    loop_stack, sub_depth = [], 0
    func_stack = []  # (name, brace depth at its body's start)
    brace_depth = 0
    case_stack = []  # "subject", "in", "pattern", "body"
    expect = None  # "for-name", "for-in", "func-body"
    pending_func = None
    last_close = None
    if_depth, cond_next = [0], [False]
    sub_ids, sub_count = [], [0]
    i = 0

    def flush():
        nonlocal cur, cmdpos, last_close
        if cur.assigns or cur.words or cur.redirs or cur.arrays:
            cur.func = func_stack[-1][0] if func_stack else None
            cur.in_loop = len(loop_stack)
            cur.in_sub = sub_depth
            cur.in_cond = bool(if_depth[0] or case_stack or cond_next[0])
            cur.sub_path = tuple(sub_ids)
            cmds.append(cur)
        cur = Simple()
        cmdpos = True

    while i < len(toks):
        tok = toks[i]
        kind = tok[0]
        if kind == "nl" or (kind == "op" and tok[1] in (";", "&", "&&", "||", "|", "|&")):
            sep = tok[1] if kind == "op" else None
            if sep in ("&", "|", "|&"):
                cond_next[0] = True  # this command runs in a subshell
            flush()
            cond_next[0] = sep in ("&&", "||", "|", "|&")
            if case_stack and case_stack[-1] == "in" and kind == "nl":
                pass
            last_close = None
            i += 1
            continue
        if kind == "op" and tok[1] in (";;", ";&", ";;&"):
            flush()
            if case_stack:
                case_stack[-1] = "pattern"
            i += 1
            continue
        if case_stack and case_stack[-1] == "pattern":
            if kind == "w" and tok[1].lit == "esac":
                case_stack.pop()
                flush()
                last_close = "esac"
                cmdpos = False
                i += 1
                continue
            if kind == "op" and tok[1] == ")":
                case_stack[-1] = "body"
                cmdpos = True
                i += 1
                continue
            if kind == "op" and tok[1] in ("(", "|"):
                i += 1
                continue
            if kind == "w":
                cur.arrays.append(tok[1])  # a pattern: its substitutions run, it runs nothing itself
                i += 1
                continue
            raise Unreadable("a case pattern the check cannot read")
        if kind == "cond":
            cur.arrays.extend(tok[1])
            cur.words.append(Word("[[", "[[", [], False, False))
            i += 1
            cmdpos = False
            continue
        if kind == "arith" and expect == "for-name":  # for (( … )); do
            cur.arrays.append(Word("((", None, tok[1], False, False))
            expect = "for-in"
            i += 1
            continue
        if kind == "arith":
            cur.arrays.append(Word("((", None, tok[1], False, False))
            cur.words.append(Word("((", "((", [], False, False))
            i += 1
            cmdpos = False
            continue
        if kind == "redir":
            _, op, fd, w, body = tok
            cur.redirs.append((op, fd, w, body))
            if not cur.words and not cur.assigns and last_close:
                cur.after_close = last_close
            i += 1
            continue
        if kind == "op":
            op = tok[1]
            if op == "(":
                if cmdpos and not cur.words and not cur.assigns:
                    sub_depth += 1
                    sub_count[0] += 1
                    sub_ids.append(sub_count[0])
                    cond_next[0] = False  # the subshell's first command runs whenever the subshell does
                    i += 1
                    continue
                if len(cur.words) == 1 and not cur.assigns and i + 1 < len(toks) and toks[i + 1][:2] == ("op", ")"):
                    name = cur.words[0].lit
                    if not name or not re.fullmatch(r"[A-Za-z_][\w:.-]*", name):
                        raise Unreadable("a function name the check cannot read")
                    pending_func = name
                    funcs.setdefault(name, False)
                    cur = Simple()
                    i += 2
                    cmdpos = True
                    continue
                last = cur.words[-1] if cur.words else (cur.assigns[-1] if cur.assigns else None)
                if last is not None and last.raw.endswith("=") and ASSIGN.match(last.raw) and (not cur.words or len(cur.words) > 1):
                    # NAME=( … ): array elements, which run nothing but their substitutions
                    j = i + 1
                    while j < len(toks) and toks[j][:2] != ("op", ")"):
                        if toks[j][0] == "w":
                            cur.arrays.append(toks[j][1])
                        elif toks[j][0] != "nl":
                            raise Unreadable("an array the check cannot read")
                        j += 1
                    i = j + 1
                    continue
                raise Unreadable("a ( the check cannot read")
            if op == ")":
                flush()
                if sub_depth:
                    sub_depth -= 1
                    sub_ids.pop()
                    last_close = ")"
                    if func_stack and func_stack[-1][1] == ("(", sub_depth):
                        func_stack.pop()
                cmdpos = False
                i += 1
                continue
            raise Unreadable(f"a {op} the check cannot read")
        # a word
        w = tok[1]
        lit = w.lit
        if pending_func is not None:
            if lit == "{":
                func_stack.append((pending_func, ("{", brace_depth)))
                brace_depth += 1
                pending_func = None
                i += 1
                continue
            if lit is None and w.raw == "(":
                pass
            raise Unreadable("a function body that is not { … }")
        if expect == "for-name":
            if not lit or not re.fullmatch(r"[A-Za-z_]\w*", lit):
                raise Unreadable("a for loop the check cannot read")
            cur.arrays.append(Word(lit, None, [], False, False))  # marks a name set by the loop
            cmds.append(_setter(lit, func_stack, loop_stack, sub_depth))
            expect = "for-in"
            i += 1
            continue
        if expect == "for-in":
            if lit == "in":
                expect = "for-words"
                i += 1
                continue
            if lit == "do":
                expect = None
                loop_stack.append("for")
                cur = Simple()
                cmdpos = True
                i += 1
                continue
            raise Unreadable("a for loop the check cannot read")
        if expect == "for-words":
            if lit == "do":
                expect = None
                loop_stack.append("for")
                cur = Simple()
                cmdpos = True
                i += 1
                continue
            cur.arrays.append(w)
            i += 1
            continue
        if cmdpos and not cur.words and not cur.assigns and lit in KEYWORDS:
            if lit in ("time", "coproc", "select"):
                raise Unreadable(f"{lit}, which the check does not read")
            if lit == "function":
                j = i + 1
                if j >= len(toks) or toks[j][0] != "w" or not toks[j][1].lit:
                    raise Unreadable("a function the check cannot read")
                pending_func = toks[j][1].lit
                funcs.setdefault(pending_func, False)
                i = j + 1
                if i + 1 < len(toks) and toks[i][:2] == ("op", "(") and toks[i + 1][:2] == ("op", ")"):
                    i += 2
                continue
            if lit == "for":
                cur.arrays.clear()
                expect = "for-name"
                i += 1
                continue
            if lit in ("while", "until"):
                loop_stack.append(lit)
                i += 1
                continue
            if lit == "done":
                if not loop_stack:
                    raise Unreadable("a done with no loop")
                loop_stack.pop()
                last_close = "done"
                cmdpos = False
                i += 1
                continue
            if lit == "case":
                j = i + 1
                if j >= len(toks) or toks[j][0] != "w":
                    raise Unreadable("a case the check cannot read")
                cur.arrays.append(toks[j][1])
                if j + 1 >= len(toks) or toks[j + 1][0] != "w" or toks[j + 1][1].lit != "in":
                    raise Unreadable("a case the check cannot read")
                flush()
                case_stack.append("pattern")
                i = j + 2
                continue
            if lit == "esac":
                if not case_stack:
                    raise Unreadable("an esac with no case")
                case_stack.pop()
                last_close = "esac"
                cmdpos = False
                i += 1
                continue
            if lit == "{":
                brace_depth += 1
                i += 1
                continue
            if lit == "}":
                brace_depth -= 1
                if func_stack and func_stack[-1][1] == ("{", brace_depth):
                    func_stack.pop()
                last_close = "}"
                cmdpos = False
                i += 1
                continue
            if lit in ("fi",):
                if_depth[0] -= 1
                last_close = "fi"
                cmdpos = False
                i += 1
                continue
            if lit == "if":
                if_depth[0] += 1
            i += 1  # if then elif else do ! in
            continue
        if not cur.words and ASSIGN.match(w.raw) and not w.raw.startswith("="):
            cur.assigns.append(w)
            i += 1
            continue
        cur.words.append(w)
        cmdpos = False
        i += 1
    flush()
    if loop_stack or func_stack or case_stack or sub_depth or pending_func or expect:
        raise Unreadable("shell text that does not close (a loop, case, function or subshell)")
    for c in cmds:
        if c.func and c.words and c.words[0].raw in ('"$@"', '"${@}"', "$@"):
            funcs[c.func] = True
    for c in cmds:
        # a wrapper: `git -c … "$@"` runs a literal command with the call's arguments after it
        if (c.func and funcs.get(c.func) is not True and len(c.words) > 1 and c.words[-1].raw in ('"$@"', '"${@}"')
                and all(w.lit is not None for w in c.words[:-1])):
            c.wrapper = True
            if not isinstance(funcs.get(c.func), list):
                funcs[c.func] = []
            funcs[c.func].append(c.words[:-1])
    return cmds, funcs


def _setter(name, func_stack, loop_stack, sub_depth):
    """A marker command for a name a for loop sets (to a value the check does not read)."""
    c = Simple()
    c.assigns.append(Word(name + "=", None, [], False, False))
    c.func = func_stack[-1][0] if func_stack else None
    c.in_loop, c.in_sub = len(loop_stack), sub_depth
    return c

# names that change what later commands load or run: never set in an id-token job (env:, $GITHUB_ENV,
# export, NAME=value)
DANGER = re.compile(
    r"^(?:PATH|BASH_ENV|ENV|BASHOPTS|SHELLOPTS|PS4|PROMPT_COMMAND|CDPATH|GLOBIGNORE|LD_\w+|DYLD_\w+"
    r"|NODE_OPTIONS|NODE_PATH|PYTHON\w*|PERL5\w*|PERLLIB|RUBYOPT|RUBYLIB|GCONV_PATH"
    r"|GIT_CONFIG(?!_COUNT$|_KEY_\d+$|_VALUE_\d+$)\w*|GIT_EXEC_PATH|GIT_SSH\w*|GIT_ASKPASS|GIT_EDITOR|GIT_PAGER|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND"
    r"|GIT_TEMPLATE_DIR|GIT_DIR|GIT_WORK_TREE|SSH_ASKPASS|EDITOR|VISUAL|PAGER|BROWSER|(?i:npm_config_(?:script_shell|node_options|init_module|onload_script|globalconfig|ignore_scripts|prefix|shell))"
    r"|COREPACK_\w+|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|CLASSPATH|DOTNET_\w+|AZURE_EXTENSION_\w+"
    r"|GITHUB_(?:ENV|PATH|WORKSPACE|OUTPUT|STATE|STEP_SUMMARY|ACTION_PATH)|RUNNER_(?:TEMP|TOOL_CACHE)|ACTIONS_\w+)$"
)
# builtins that run nothing else (trap, eval, exec with a command, command, source, mapfile -C are read apart)
BUILTINS = {
    "echo", "printf", "test", "[", "[[", "((", "true", "false", ":", "exit", "return", "break", "continue", "set",
    "shift", "unset", "export", "readonly", "local", "declare", "typeset", "read", "wait", "kill", "shopt",
    "umask", "ulimit", "getopts", "let", "jobs", "disown", "times", "pwd", "type", "cd", "pushd", "popd",
}
# programs that read and print data, or write files the check sees (handled below); none runs another program
TOOLS = {
    "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "grep", "egrep", "fgrep", "jq", "date", "basename",
    "dirname", "realpath", "readlink", "mktemp", "ls", "stat", "touch", "mkdir", "rm", "rmdir", "chmod", "base64",
    "sha256sum", "sha1sum", "sha512sum", "md5sum", "cmp", "diff", "comm", "paste", "seq", "od", "xxd", "hexdump",
    "file", "du", "df", "id", "whoami", "uname", "hostname", "column", "fold", "nl", "rev", "tac", "numfmt", "iconv",
    "gzip", "zcat", "sleep", "printenv", "yes", "nproc", "expr", "envsubst", "tee", "cp", "mv", "install", "ln",
    "sed", "awk", "find", "tar", "unzip", "zip", "curl", "wget", "git", "gh", "az", "docker", "npm", "node",
    "python3", "python", "bash", "sh", "openssl", "truncate", "split",
}
OUTSIDE_VARS = {"RUNNER_TEMP", "GITHUB_STEP_SUMMARY", "GITHUB_OUTPUT", "GITHUB_STATE"}
PATH_DIRS = re.compile(r"^(?:/usr/(?:local/)?s?bin|/s?bin|/opt|/home/runner/\.local/bin|~/\.local/bin|\$\{?HOME\}?/\.local/bin)(?:/|$)")
HOME_LOADS = re.compile(r"^(?:~|\$\{?HOME\}?)/(?:\.bash\w*|\.profile|\.gitconfig|\.config/git|\.local/bin|\.npmrc|\.pydistutils|\.config/pip|\.pip|\.ssh)")
GIT_READ = {
    "rev-parse", "log", "show", "diff", "status", "ls-remote", "ls-files", "ls-tree", "describe", "cat-file",
    "for-each-ref", "merge-base", "rev-list", "name-rev", "symbolic-ref", "branch", "tag", "remote", "fetch",
    "push", "config", "init", "add", "commit", "notes", "update-ref", "verify-tag", "verify-commit", "show-ref",
    "check-ignore", "shortlog", "grep", "version", "var", "count-objects", "rm", "check-ref-format", "hash-object",
    "write-tree", "commit-tree", "mktag", "diff-tree", "diff-index", "cherry",
}
GIT_TREE = {"checkout", "switch", "reset", "restore", "pull", "merge", "rebase", "cherry-pick", "revert", "am", "apply",
            "stash", "read-tree", "checkout-index", "sparse-checkout", "mv", "clean", "clone"}
GIT_CONFIG_BAD = re.compile(
    r"^(?:alias\.|core\.(?:hookspath|sshcommand|fsmonitor|pager|editor|askpass|gitproxy|attributesfile|excludesfile)"
    r"|credential\.(?:.*\.)?helper|include\.|includeif\.|url\.|filter\.|diff\.\S*\.(?:command|textconv)|merge\.\S*\.driver"
    r"|sequence\.editor|gpg\.\S*program|uploadpack\.|receive\.|protocol\.)",
    re.I,
)
# git settings set to a value that turns the feature off: hardening, not a way to run commands
GIT_NEUTRAL = {("core.hookspath", "/dev/null"), ("core.fsmonitor", "false"), ("core.excludesfile", "/dev/null"),
               ("core.attributesfile", "/dev/null"), ("credential.helper", ""), ("core.askpass", ""),
               ("core.pager", "cat"), ("protocol.file.allow", "never"), ("protocol.ext.allow", "never")}
ENV_NEUTRAL = {("GIT_CONFIG_GLOBAL", "/dev/null"), ("GIT_CONFIG_SYSTEM", "/dev/null"), ("GIT_CONFIG_NOSYSTEM", "1"),
               ("GIT_CONFIG_NOSYSTEM", "true"), ("GIT_TEMPLATE_DIR", ""), ("GIT_PAGER", "cat"), ("PAGER", "cat")}


def git_setting_ok(key, value):
    """A git -c / GIT_CONFIG_KEY_n setting: fine unless it can run commands (then only a value that turns it off)."""
    if key is None:
        return False
    if not GIT_CONFIG_BAD.match(key):
        return True
    return value is not None and (key.lower(), value) in GIT_NEUTRAL


SAFE_FD = re.compile(r"^(?:[0-9]+|-)$")
CODE_ENV_REVIEWED = {"scripts/app-config-apply.mjs"}  # node code that writes $GITHUB_ENV: reviewed (.github#271)
# shell that writes $GITHUB_ENV in another form: reviewed. azure-kv-read.sh writes NAME<<DELIM blocks through
# $TARGET_FILE and refuses the DANGER names itself.
SHELL_ENV_REVIEWED = {"scripts/azure-kv-read.sh"}
# node code that starts a process through a wrapper (run(file, args)), each call a literal command: reviewed.
CODE_EXEC_REVIEWED = {"scripts/lib-release.mjs"}


class Ctx:
    """Per job: findings, files run or read as code [(rel, where)], writes [(mark, where, kind)], symlink and
    mount flags, the npm ci --prefix dirs, and files already read."""

    def __init__(self, root, findings):
        self.root, self.findings = root, findings
        self.runs, self.writes = [], []
        self.symlink = self.mount = False
        self.npm_ci = set()
        self.seen = {}

    def fail(self, where, msg):
        self.findings.append(f"{where}: {msg}")


def literal_args(words):
    return [w.lit for w in words]


def check_text(ctx, text, where, cwd, script_dir, env, outer=None):
    """Read shell text. Returns {function name: runs its arguments} for what it defines (source reads them)."""
    try:
        cmds, funcs = parse(text)
    except Unreadable as e:
        ctx.fail(where, f"has shell the check cannot read ({e})")
        return {}, False
    st = State(ctx, where, cwd, script_dir, env, cmds, funcs, parse, Unreadable)
    # sourced files first: their functions are commands here
    for c in cmds:
        if c.words and c.words[0].lit in ("source", ".") and len(c.words) > 1:
            path = st.resolve(c.words[1], st.cwd_of(c))
            if path is not None and path.endswith((".sh", ".bash")) or (path is not None and "." not in os.path.basename(path)):
                funcs.update(scan_file(ctx, path, f"{where}", st.cwd_of(c), env, "source")[0])
    st.funcs = {**((outer.funcs if outer else None) or {}), **funcs}
    if outer is not None:
        for k, v in outer.assigned.items():
            st.assigned.setdefault(k, list(v))
    for c in cmds:
        st.check(c)
    return funcs, any(c.func is None and c.words and c.words[0].raw in RUNS_ARGS for c in cmds)



def sed_problem(text):
    """None when a sed script uses only commands that edit the stream (s, y, d, p, q, a/i/c text, …), with s
    flags that neither run (e) nor write (w); else what is wrong. e, w, W, r, R, F, v, z and the rest fail."""
    if text is None:
        return "the check cannot read"
    n, i = len(text), 0

    def delimited(i, d, parts):
        for _ in range(parts):
            while i < n and text[i] != d:
                i += 2 if text[i] == "\\" else 1
            if i >= n:
                return None
            i += 1
        return i

    while i < n:
        while i < n and text[i] in " \t\n;":
            i += 1
        if i >= n:
            break
        for _ in range(2):  # an address, or a range of two
            if i < n and text[i] == "/":
                i = delimited(i + 1, "/", 1)
            elif i < n and text[i] == "\\" and i + 1 < n:
                i = delimited(i + 2, text[i + 1], 1)
            else:
                while i < n and (text[i].isdigit() or text[i] in "$~+"):
                    i += 1
            if i is None:
                return "the check cannot read"
            while i < n and text[i] in "IM":
                i += 1
            if i < n and text[i] == ",":
                i += 1
                continue
            break
        while i < n and text[i] in " !":
            i += 1
        if i >= n:
            break
        cmd = text[i]
        i += 1
        if cmd in "sy":
            if i >= n or text[i] in "\\\n":
                return "the check cannot read"
            i = delimited(i + 1, text[i], 2 if cmd == "s" else 2)
            if i is None:
                return "the check cannot read"
            flags = ""
            while i < n and text[i] not in " \t\n;}":
                flags += text[i]
                i += 1
            if cmd == "s" and not re.fullmatch(r"[gpIiMm0-9]*", flags):
                return "whose s flags run commands or write files"
        elif cmd in "aic":  # text to the end of the line, and on past a line that ends in a backslash
            while i < n and (text[i] != "\n" or text[i - 1] == "\\"):
                i += 1
        elif cmd in ":bt":
            while i < n and text[i] not in "\n;":
                i += 1
        elif cmd in "dDpPqQnNgGhHxl={}":
            while i < n and text[i].isdigit():
                i += 1
        else:
            return f"with a {cmd} command, which runs commands, reads or writes files, or the check does not read"
    return None

class State:
    def __init__(self, ctx, where, cwd, script_dir, env, cmds, funcs, parse, Unreadable):
        self.ctx, self.where, self.script_dir, self.env = ctx, where, script_dir, env
        self.funcs, self.parse, self.Unreadable = funcs, parse, Unreadable
        self.cmds = cmds
        self.cwds = [cwd] * len(cmds)  # until the cwd pass below sets them
        self.assigned = {}
        for c in cmds:
            words = c.assigns + ([w for w in c.words[1:] if c.words[0].lit in ("local", "export", "declare", "typeset", "readonly")] if c.words else [])
            for w in words:
                m = re.match(r"^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=", w.raw)
                if m:
                    self.assigned.setdefault(m.group(1), []).append(w.raw[m.end():] if w.lit is None or not w.raw.endswith("=") else w.raw[m.end():])
            if c.words and c.words[0].lit in ("read", "mapfile", "readarray", "getopts"):
                for w in c.words[1:]:
                    if w.lit and re.fullmatch(r"[A-Za-z_]\w*", w.lit):
                        self.assigned.setdefault(w.lit, []).append(None)
            if c.words and c.words[0].lit == "printf" and len(c.words) > 2 and c.words[1].lit == "-v":
                self.assigned.setdefault(c.words[2].lit or "", []).append(None)
        # names a builtin sets to a value the check does not read: read, mapfile, getopts, printf -v, unset
        self.set_by_builtin = set()
        for c in cmds:
            head = c.words[0].lit if c.words else None
            if head == "printf" and len(c.words) > 2 and c.words[1].lit == "-v":
                self.set_by_builtin.add(c.words[2].lit)
            elif head in ("read", "mapfile", "readarray", "getopts", "unset"):
                for w in c.words[1:]:
                    name = re.match(r"^([A-Za-z_]\w*)", w.lit or "")
                    if w.lit is None or name:
                        self.set_by_builtin.add(name.group(1) if name else None)
            for w in c.assigns + (c.words[1:] if head in ("local", "declare", "typeset", "export", "readonly") else []):
                m = re.match(r"^([A-Za-z_]\w*)\[", w.raw)
                if m:
                    self.set_by_builtin.add(m.group(1))  # NAME[i]=…: an element set apart from NAME=( … )
        # NAME=( … ) arrays: their elements (NAME+=( … ) only adds arguments)
        self.arrays = {}
        for c in cmds:
            for w in c.assigns:
                m = re.fullmatch(r"([A-Za-z_]\w*)=", w.raw)
                if m and not c.words:
                    self.arrays.setdefault(m.group(1), []).append(list(c.arrays))
        # cwd per command: a cd the check follows moves it; any other cd (or one inside a loop, a function
        # or ( )) leaves it unknown for every command after it
        # (or one inside if/case, after && or ||, in a pipe), and a source of a file that may cd, the same
        # a cd inside ( ) moves only the commands after it in the same ( ), which the stack scopes
        self.cwds, here = [], cwd
        stack = [((), cwd)]  # (subshell path, cwd outside it)
        for c in cmds:
            while stack[-1][0] != c.sub_path[:len(stack[-1][0])] or len(stack[-1][0]) > len(c.sub_path):
                here = stack.pop()[1]
            if c.sub_path != stack[-1][0]:
                stack.append((c.sub_path, here))
            self.cwds.append(here)
            head = c.words[0].lit if c.words else None
            if head in ("cd", "pushd", "popd"):
                target = c.words[1] if len(c.words) > 1 else None
                if head == "cd" and target is not None and len(c.words) == 2 and not (c.func or c.in_loop or c.in_cond):
                    here = self.dir_of(target, here)
                else:
                    here = None
                if c.in_sub and c.sub_path == stack[-1][0] and len(stack) > 1 and not (c.func or c.in_loop or c.in_cond):
                    pass  # restored when the subshell ends
                elif c.in_sub:
                    stack = [(p, None) for p, _ in stack]  # a cd the check cannot scope: unknown after it too
            elif head in ("source", ".") or (c.words and c.words[0].raw in RUNS_ARGS):
                path = self.resolve(c.words[1], here) if head in ("source", ".") and len(c.words) > 1 else None
                # kept only when the file cannot move it: no cd, pushd, popd or nested source in it
                if path is None or re.search(r"\b(?:cd|pushd|popd|source|eval)\b|(?:^|[;&|({]|then|do|else)\s*\.\s", open(path, encoding="utf-8", errors="replace").read(), re.M):
                    here = None

    def cwd_of(self, c):
        return self.cwds[self.cmds.index(c)]

    def fail(self, msg):
        self.ctx.fail(self.where, msg)

    # --- paths ---------------------------------------------------------------------------------------------
    def strip_prefix(self, raw):
        """(path text, base) for a word naming a repo path: a literal relative path, or one after
        $GITHUB_WORKSPACE, ${{ github.workspace }}, .github-workflows-src/ or the script's own directory."""
        path, base = raw, "cwd"
        if len(path) >= 2 and path[0] == path[-1] and path[0] in "\"'":
            path = path[1:-1]
        for prefix in ("${GITHUB_WORKSPACE}/", "$GITHUB_WORKSPACE/", "${{ github.workspace }}/"):
            if path.startswith(prefix):
                path, base = path[len(prefix):], "root"
        for prefix in ('$(dirname "$0")/', '$(dirname "${BASH_SOURCE[0]}")/', '"$(dirname "$0")"/', '"$(dirname "${BASH_SOURCE[0]}")"/'):
            if path.startswith(prefix):
                path, base = path[len(prefix):], "script"
        m = re.match(r'^"?\$\{?([A-Za-z_]\w*)\}?"?/', path)
        if m and self.is_script_dir(m.group(1)):
            path, base = path[m.end():], "script"
        elif m and self.is_root_dir(m.group(1)):
            path, base = path[m.end():], "root"
        if path.startswith(".github-workflows-src/"):
            path, base = path[len(".github-workflows-src/"):], "root"
        while path.startswith("./"):
            path = path[2:]
        return path, base

    def is_script_dir(self, name):
        vals = self.assigned.get(name) or []
        pat = re.compile(r'^"\$\(cd "\$\(dirname "(?:\$0|\$\{BASH_SOURCE\[0\]\})"\)" && pwd\)"$')
        return bool(vals) and all(v is not None and pat.match(v) for v in vals)

    def is_root_dir(self, name):
        """REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)" in a local action under actions/<name>."""
        vals = self.assigned.get(name) or []
        pat = re.compile(r'^"\$\(cd "\$\{?GITHUB_ACTION_PATH\}?/\.\./\.\." && pwd\)"$')
        return bool(vals) and all(v is not None and pat.match(v) for v in vals)

    def resolve(self, word, cwd=None, must_exist=True):
        """The absolute path of a repo file a word names, or None."""
        if word.subs and not re.search(r'\$\(dirname "(?:\$0|\$\{BASH_SOURCE\[0\]\})"\)', word.raw):
            return None
        path, base = self.strip_prefix(word.raw)
        if word.lit is not None:
            path, base = self.strip_prefix(word.lit)
        if re.search(r"[$`\"'\\*?\[]", path) or path.startswith(("/", "~")) or not path:
            return None
        start = {"root": self.ctx.root, "script": self.script_dir, "cwd": cwd}[base]
        if start is None:
            return None
        full = os.path.normpath(os.path.join(start, path))
        root = os.path.realpath(self.ctx.root)
        if not (full + os.sep).startswith(root + os.sep):
            return None
        if must_exist and not os.path.isfile(os.path.realpath(full)):
            return None
        if must_exist and not os.path.realpath(full).startswith(root + os.sep):
            return None
        return full

    def dir_of(self, word, here):
        if word.lit is not None and word.lit in ("-", "~"):
            return None
        path, base = self.strip_prefix(word.lit if word.lit is not None else word.raw)
        if re.search(r"[$`\"'\\*?\[]", path) or path.startswith(("/", "~")):
            return None
        start = {"root": self.ctx.root, "script": self.script_dir, "cwd": here}[base]
        if start is None:
            return None
        full = os.path.normpath(os.path.join(start, path))
        return full if os.path.isdir(full) and full.startswith(os.path.realpath(self.ctx.root)) else None

    def var_class(self, name, seen=()):
        """'outside' (temp, summary, output files), 'env' or 'path' ($GITHUB_ENV / $GITHUB_PATH), or None."""
        if name in OUTSIDE_VARS:
            return "outside"
        if name == "GITHUB_ENV":
            return "outside" if env_in_temp(self.env) else "env"
        if name == "GITHUB_PATH":
            return "path"
        if name in seen:
            return None
        vals = list(self.assigned.get(name) or [])
        if not vals and name in self.env:
            vals = [str(self.env[name])]
        if not vals:
            return None
        classes = {self.value_class(v, seen + (name,)) if v is not None else None for v in vals}
        for cls in ("env", "path"):
            if cls in classes and classes <= {cls, "outside"}:
                return cls
        return classes.pop() if len(classes) == 1 else None

    def value_class(self, raw, seen=()):
        v = raw.strip()
        m = re.fullmatch(r'"?\$\{?([A-Za-z_]\w*)(?::-)?\}?"?', v)  # "${GITHUB_ENV:-}"
        if m:
            return self.var_class(m.group(1), seen)
        if len(v) >= 2 and v[0] == v[-1] == '"':
            v = v[1:-1]
        if re.match(r"^\$\{\{\s*runner\.temp\s*\}\}(?:/|$)", v) or re.match(r"^/(?:tmp|dev)(?:/|$)", v):
            return "outside"
        mk = re.fullmatch(r'\$\(\s*mktemp((?:\s+-[dtuq]+)*)((?:\s+(?:-p|--tmpdir(?:=|\s+))\s*\S+)?)(\s+\S+)?\s*\)', v)
        if mk:
            where_ = (mk.group(2) or "") + (mk.group(3) or "")
            # no template (the temp dir), -t, or a dir/template under the runner's temp dir or /tmp
            if not where_.strip() or "t" in mk.group(1) or re.match(r'\s*(?:-p\s+|--tmpdir[=\s]+)?"?(?:\$\{?RUNNER_TEMP|/tmp/)', where_):
                return "outside"
            return None
        m = re.match(r"^\$\{?([A-Za-z_]\w*)\}?(?=/|$|\")", v)
        if m:
            return self.var_class(m.group(1), seen)
        return None

    def write_class(self, word, cwd):
        """Where a write lands: 'outside', 'env', 'path', 'null', ('repo', rel path) or ('any', None)."""
        raw = word.lit if word.lit is not None else word.raw
        if raw in ("/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty") or SAFE_FD.match(raw or ""):
            return "null"
        if word.lit is not None and re.match(r"^/(?:tmp|dev)/", word.lit):
            return "outside"
        if PATH_DIRS.match(raw) or HOME_LOADS.match(raw):
            return "loads"
        if (word.lit or "").startswith("/") or raw.startswith(("~", "$HOME", "${HOME}", '"$HOME', '"${HOME}')):
            return "elsewhere"
        cls = self.value_class(raw)
        if cls in ("outside", "env", "path"):
            return cls
        path = self.resolve(word, cwd, must_exist=False)
        if path is not None:
            rel = os.path.relpath(path, os.path.realpath(self.ctx.root))
            return ("repo", rel)
        if word.subs or "${{" in word.raw or "$" in word.raw.split("/", 1)[0]:
            return "unplaced"  # its value names the file: it could be $GITHUB_ENV, $GITHUB_PATH or a PATH dir
        return ("any", None)

    def record_write(self, word, cwd, what, kind="write"):
        cls = self.write_class(word, cwd)
        if cls in ("null", "outside"):
            return
        if cls == "env" and self.where in SHELL_ENV_REVIEWED:
            return
        if cls == "env":
            self.fail(f"writes $GITHUB_ENV in a form the check does not read ({what}); only echo or printf \"NAME=…\" >> \"$GITHUB_ENV\" is read")
        elif cls == "path":
            self.fail(f"adds to $GITHUB_PATH ({what}), which changes what later steps run")
        elif cls == "loads":
            self.fail(f"writes {word.raw} ({what}), a place commands or config are loaded from")
        elif cls == "unplaced":
            self.fail(f"writes {word.raw} ({what}), a path the check cannot place")
        elif cls == "elsewhere":
            self.fail(f"writes {word.raw} ({what}), outside the workspace and the runner's temp dir")
        else:
            rel = cls[1]
            if rel is not None and (rel == ".git" or rel.startswith(".git/") or "/.git/" in rel):
                self.fail(f"writes into .git ({what})")
            self.ctx.writes.append((rel, f"{self.where} ({what})", kind))

    # --- commands --------------------------------------------------------------------------------------------
    def subs_of(self, c):
        for w in c.assigns + c.words + c.arrays + [r[2] for r in c.redirs]:
            for sub in w.subs:
                yield sub

    def check(self, c):
        cwd = self.cwd_of(c)
        for sub in self.subs_of(c):
            check_text(self.ctx, sub, self.where, cwd, self.script_dir, self.env, self)
        for w in c.assigns:
            self.check_assign(w)
        if c.words and c.words[0].lit in ("read", "mapfile", "readarray", "getopts", "printf"):
            for w in c.words[1:]:
                if w.lit is not None and re.fullmatch(r"[A-Za-z_]\w*", w.lit) and DANGER.match(w.lit) and (c.words[0].lit != "printf" or w is c.words[2]):
                    self.fail(f"sets {w.lit} with {c.words[0].lit}, which changes what commands load or run")
        for op, fd, target, body in c.redirs:
            if op in (">", ">>", ">|", "&>", "&>>", "<>") or (op == ">&" and not SAFE_FD.match(target.lit or "")):
                if not self.env_write_ok(c, op, target):
                    self.record_write(target, cwd, f"{(c.words[0].raw + ' ') if c.words else ''}{op} {target.raw}".strip())
            if op in ("<<", "<<-") and body is not None and body[1]:
                try:
                    from_subs = self.expand(body[0])
                except Unreadable as e:
                    self.fail(f"has a here-doc the check cannot read ({e})")
                    from_subs = []
                for sub in from_subs:
                    check_text(self.ctx, sub, self.where, cwd, self.script_dir, self.env, self)
        if not c.words:
            return
        self.command(c, c.words, cwd)

    def check_assign(self, w):
        m = re.match(r"^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=", w.raw)
        if not m:
            return
        name = m.group(1)
        value = w.lit.split("=", 1)[1] if w.lit is not None else None
        if DANGER.match(name) and (name, value) not in ENV_NEUTRAL:
            self.fail(f"sets {name}, which changes what commands load or run")
        if re.fullmatch(r"GIT_CONFIG_KEY_\d+", name):
            pair = self.assigned.get("GIT_CONFIG_VALUE_" + name.rsplit("_", 1)[1]) or [None]
            pv = pair[0].strip('"\'') if len(pair) == 1 and pair[0] is not None and "$" not in pair[0] else None
            if value is None or not git_setting_ok(value, pv):
                self.fail(f"sets {w.raw}, a git setting that runs commands or the check cannot read")

    def env_write_ok(self, c, op, target):
        """The one $GITHUB_ENV write the check reads: echo "NAME=value" >> "$GITHUB_ENV", one double-quoted word
        with no quote, backslash or backtick in it (so one line), and NAME not one that changes what later steps
        load or run. printf, tee, cat, { …; } >>, a variable holding the path, or anything else fails."""
        if self.write_class(target, None) != "env":
            return False
        if op != ">>" or target.raw not in ('"$GITHUB_ENV"', '"${GITHUB_ENV}"', "$GITHUB_ENV", "${GITHUB_ENV}"):
            return False
        if "GITHUB_ENV" in self.env:
            return False
        if c.after_close or len(c.words) != 2 or c.words[0].lit != "echo":
            return False
        m = re.fullmatch(r'"([A-Za-z_]\w*)=([^"\\`]*)"', c.words[1].raw)
        if not m:
            return False
        if DANGER.match(m.group(1)):
            self.fail(f"sets {m.group(1)} for later steps, which changes what they load or run")
        return True

    def expand(self, text):
        return expand_text(text)

    def command(self, c, words, cwd):
        head = words[0]
        name = head.lit
        arr = re.fullmatch(r'"\$\{([A-Za-z_]\w*)\[@\]\}"', head.raw)
        if arr and (arr.group(1) in self.set_by_builtin or None in self.set_by_builtin):
            self.fail(f"runs {head.raw}, an array a builtin or an element assignment changes")
            return
        if arr and arr.group(1) in self.arrays:
            for elems in self.arrays[arr.group(1)]:
                if not elems or elems[0].lit is None:
                    self.fail(f"runs {head.raw}, an array whose first word the check cannot read")
                    return
                self.command(c, elems + words[1:], cwd)
            return
        if name is None or head.glob:
            if head.raw in RUNS_ARGS and (c.func or self.script_dir is not None):
                return  # the function runs its arguments: each call is read as a command
            self.run_path_word(c, words, cwd)
            return
        if name and re.fullmatch(r"/(?:usr/)?bin/[\w.+-]+", name) and os.path.basename(name) in (BUILTINS | TOOLS):
            self.command(c, [Word(os.path.basename(name), os.path.basename(name), [], False, False)] + words[1:], cwd)
            return
        if name in self.funcs:
            kind = self.funcs[name]
            if isinstance(kind, list):
                for prefix in kind:
                    self.command(c, prefix + words[1:], cwd)
            elif kind and len(words) > 1:
                self.command(c, words[1:], cwd)
            return
        if "/" in name:
            self.run_path_word(c, words, cwd)
            return
        if c.wrapper and words is c.words:
            return  # read at each call of the function, with the call's arguments in place of "$@"
        handler = getattr(self, "cmd_" + name.replace("-", "_").replace(".", "dot").replace("[", "test"), None)
        if handler:
            handler(c, words, cwd)
            return
        if name in BUILTINS or name in TOOLS:
            self.writes_of(c, name, words, cwd)
            return
        self.fail(f"runs {name}, which is not on the id-token allowlist")

    def run_path_word(self, c, words, cwd):
        head = words[0]
        nm = re.fullmatch(r"(.*)/node_modules/\.bin/([\w.-]+)", (head.lit if head.lit is not None else head.raw).strip('"'))
        if nm:
            prefix, _ = self.strip_prefix(nm.group(1))
            prefix = os.path.normpath(prefix)
            if prefix in self.ctx.npm_ci and os.path.isfile(os.path.join(self.ctx.root, prefix, "package-lock.json")):
                self.ctx.runs.append((os.path.join(prefix, "package-lock.json"), self.where))
                return
            self.fail(f"runs {head.raw}, a node_modules tool no npm ci --ignore-scripts --prefix in this job installs")
            return
        if head.lit is not None and re.fullmatch(r"/(?:usr/(?:local/)?)?bin/[\w.+-]+", head.lit):
            base = os.path.basename(head.lit)
            from_words = [type(head)(base, base, [], False, False)] + words[1:]
            self.command(c, from_words, cwd)
            return
        path = self.resolve(head, cwd)
        if path is None:
            self.fail(f"runs {head.raw}, which is not a literal command or a file in this repository")
            return
        self.run_file(c, path, words[1:], cwd, "run")

    def run_file(self, c, path, args, cwd, runner):
        ctx = self.ctx
        rel = os.path.relpath(path, os.path.realpath(ctx.root))
        _, runs_args = scan_file(ctx, path, self.where, cwd, self.env, runner)
        if runs_args and args:
            self.command(c, args, cwd)

    # --- builtins and tools with rules ---------------------------------------------------------------------
    def cmd_eval(self, c, words, cwd):
        self.fail("runs eval, which is not on the id-token allowlist")

    def cmd_exec(self, c, words, cwd):
        if len(words) > 1:
            self.fail("runs exec with a command, which is not on the id-token allowlist")

    def cmd_command(self, c, words, cwd):
        if len(words) >= 2 and words[1].lit in ("-v", "-V"):
            return
        i = 1
        while i < len(words) and words[i].lit in ("-p", "--"):
            i += 1
        if i >= len(words) or (words[i].lit or "-").startswith("-"):
            self.fail("runs command in a form the check cannot read")
            return
        self.command(c, words[i:], cwd)

    def cmd_trap(self, c, words, cwd):
        if len(words) < 2 or words[1].lit in ("-", "", "-p", "-l"):
            return
        if words[1].lit is None:
            self.fail(f"sets a trap the check cannot read ({words[1].raw})")
            return
        check_text(self.ctx, words[1].lit, self.where, cwd, self.script_dir, self.env, self)

    def cmd_source(self, c, words, cwd):
        if len(words) < 2:
            self.fail("runs source with no file")
            return
        path = self.resolve(words[1], cwd)
        if path is None:
            self.fail(f"sources {words[1].raw}, which is not a file in this repository")
            return
        self.ctx.runs.append((os.path.relpath(path, os.path.realpath(self.ctx.root)), self.where))

    cmd_dot = cmd_source

    def cmd_mapfile(self, c, words, cwd):
        if any((w.lit or "").startswith("-C") for w in words[1:]):
            self.fail("runs mapfile -C, which runs a callback")

    cmd_readarray = cmd_mapfile

    def cmd_declare(self, c, words, cwd):
        for w in words[1:]:
            if w.lit is not None and re.fullmatch(r"-\w*n\w*", w.lit):
                self.fail(f"declares a name reference ({words[0].raw} {w.raw}), which the check does not follow")
            if re.match(r"^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=", w.raw):
                self.check_assign(w)

    cmd_local = cmd_typeset = cmd_export = cmd_readonly = cmd_declare

    def cmd_timeout(self, c, words, cwd):
        i = 1
        while i < len(words) and (words[i].lit or "").startswith("-"):
            i += 2 if words[i].lit in ("-k", "-s", "--signal", "--kill-after") else 1
        if i + 1 >= len(words) or words[i].glob or not (re.fullmatch(r"[\d.]+[smhd]?", words[i].lit or "") or (words[i].lit is None and re.fullmatch(r'"\$\{?\w+\}?"', words[i].raw))):
            self.fail("runs timeout in a form the check cannot read")
            return
        self.command(c, words[i + 1:], cwd)

    def cmd_env(self, c, words, cwd):
        """env [NAME=value]... [CMD...]: each NAME is checked as an assignment, CMD as a command. Options fail."""
        i = 1
        while i < len(words) and re.match(r"^[A-Za-z_]\w*=", words[i].lit or ""):
            self.check_assign(words[i])
            i += 1
        if i < len(words):
            if (words[i].lit or "-").startswith("-"):
                self.fail(f"runs env {words[i].raw}, an option the check does not read")
                return
            self.command(c, words[i:], cwd)

    def cmd_bash(self, c, words, cwd):
        i = 1
        while i < len(words) and (words[i].lit or "").startswith("-"):
            opt = words[i].lit
            if opt == "-o" and i + 1 < len(words):
                i += 2
                continue
            if opt == "-c" and i + 1 < len(words):
                if words[i + 1].lit is None:
                    self.fail(f"runs {words[0].lit} -c with code the check cannot read ({words[i + 1].raw})")
                else:
                    # the code runs with the words after it as $0, $1, …: "$@" in it fails as at the top level
                    check_text(self.ctx, words[i + 1].lit, f"{self.where} ({words[0].lit} -c)", cwd, None, self.env, self)
                return
            if not re.fullmatch(r"-[euxvo]+|--noprofile|--norc|--posix|-e?u?o", opt) or "c" in opt.lstrip("-") and not opt.startswith("--"):
                self.fail(f"runs {words[0].lit} {opt}, which is not on the id-token allowlist")
                return
            i += 1
        if i >= len(words):
            body = next((r[3] for r in c.redirs if r[0] in ("<<", "<<-") and r[3] is not None), None)
            if body is not None and not body[1]:
                check_text(self.ctx, body[0], f"{self.where} (here-doc)", cwd, self.script_dir, self.env)
                return
            self.fail(f"runs {words[0].lit} on its input, which the check cannot read")
            return
        path = self.resolve(words[i], cwd)
        if path is None:
            self.fail(f"runs {words[0].lit} {words[i].raw}, which is not a file in this repository")
            return
        self.run_file(c, path, words[i + 1:], cwd, "bash")

    cmd_sh = cmd_bash

    def code(self, c, words, cwd, lang, opts_ok, exts, inline=()):
        i = 1
        while i < len(words) and (words[i].lit or "").startswith("-") and words[i].lit != "-":
            if words[i].lit in inline and i + 1 < len(words):
                if words[i + 1].lit is None:
                    self.fail(f"runs {words[0].lit} {words[i].lit} with code the check cannot read ({words[i + 1].raw})")
                else:
                    scan_code(self.ctx, lang, words[i + 1].lit, f"{self.where} ({words[0].lit} {words[i].lit})")
                return
            if words[i].lit not in opts_ok:
                self.fail(f"runs {words[0].lit} {words[i].raw}, which is not on the id-token allowlist")
                return
            i += 1
        if i >= len(words) or words[i].lit == "-":
            body = next((r[3] for r in c.redirs if r[0] in ("<<", "<<-") and r[3] is not None), None)
            if body is not None and not body[1]:
                scan_code(self.ctx, lang, body[0], f"{self.where} (here-doc)")
                return
            self.fail(f"runs {words[0].lit} on its input, which the check cannot read")
            return
        path = self.resolve(words[i], cwd)
        if path is None or not path.endswith(exts):
            self.fail(f"runs {words[0].lit} {words[i].raw}, which is not a {'/'.join(exts)} file in this repository")
            return
        self.run_file(c, path, words[i + 1:], cwd, lang)

    def cmd_node(self, c, words, cwd):
        self.code(c, words, cwd, "node", {"--no-warnings", "--enable-source-maps", "--no-deprecation", "--trace-warnings"}, (".js", ".mjs", ".cjs"), ("-e", "--eval", "-p", "--print"))

    def cmd_python3(self, c, words, cwd):
        self.code(c, words, cwd, "python", {"-I", "-u", "-B", "-E", "-s", "-S", "-IB", "-Iu"}, (".py",), ("-c",))

    cmd_python = cmd_python3

    def cmd_npm(self, c, words, cwd):
        from_tokens = [w.lit if w.lit is not None else "\0" for w in words]
        literal_needed = from_tokens[1:2] == ["ci"] or "\0" in from_tokens[:2]
        if (literal_needed and "\0" in from_tokens) or not npm_ok(from_tokens):
            self.fail(f"runs a package manager outside the allowlist ({' '.join(w.raw for w in words)})")
            return
        if from_tokens[1:2] == ["ci"]:
            prefix = from_tokens[from_tokens.index("--prefix") + 1] if "--prefix" in from_tokens else "."
            p, _ = self.strip_prefix(prefix)
            self.ctx.npm_ci.add(os.path.normpath(p))

    def cmd_docker(self, c, words, cwd):
        if len(words) > 1 and (words[1].lit or "-").startswith("-") and words[1].lit not in ("--version", "-v"):
            self.fail(f"runs docker {words[1].raw}, a global option the check does not read")
            return
        sub = words[1].lit if len(words) > 1 else None
        seg = " ".join(w.raw for w in words)
        if sub in ("run", "create"):
            for problem in docker_problems(seg, self.env, "\n".join(" ".join(w.raw for w in x.assigns + x.words) for x in self.cmds)):
                self.fail(problem)
            if re.search(r"(?:-v|--volume|--mount)[\s=]*[\"']?[^\s\"']*\$\{?RUNNER_TEMP", seg):
                self.ctx.mount = True
        elif sub not in {"pull", "logs", "rm", "stop", "kill", "ps", "inspect", "wait", "version", "info", "images"}:
            self.fail(f"runs docker {sub}, which is not on the id-token allowlist")

    def cmd_git(self, c, words, cwd):
        i, target = 1, None
        while i < len(words) and (words[i].lit or words[i].raw).startswith("-"):
            opt = words[i].lit
            if opt in ("-C",) and i + 1 < len(words):
                target = words[i + 1]
                i += 2
                continue
            if opt == "-c" and i + 1 < len(words):
                kv = words[i + 1].lit
                if kv is None or not git_setting_ok(kv.split("=", 1)[0], kv.split("=", 1)[1] if "=" in kv else "true"):
                    self.fail(f"runs git -c {words[i + 1].raw}, a setting that runs commands")
                i += 2
                continue
            if opt in ("--no-pager", "-P", "--literal-pathspecs", "--no-optional-locks"):
                i += 1
                continue
            self.fail(f"runs git {words[i].raw}, an option the check does not read")
            return
        if i >= len(words) or words[i].lit is None:
            self.fail("runs git with a subcommand the check cannot read")
            return
        sub = words[i].lit
        args = words[i + 1:]
        if sub == "config":
            keys = [w.lit for w in args if not (w.lit or "").startswith("-")]
            reading = any(w.lit in ("--get", "--get-all", "-l", "--list", "--unset", "--unset-all", "--get-regexp") for w in args)
            if keys and not reading:
                if keys[0] is None or not git_setting_ok(keys[0], keys[1] if len(keys) > 1 else None):
                    self.fail(f"runs git config {args[0].raw if args else ''}, a setting that runs commands or the check cannot read")
            return
        if sub in GIT_READ or (sub == "stash" and len(args) >= 1 and args[0].lit in ("list", "show")):
            return
        if (sub == "checkout" and len(args) == 2 and args[0].lit in ("-b", "-B") and not args[1].subs and not args[1].glob
                and "${{" not in args[1].raw and (args[1].lit is not None or args[1].raw.startswith('"'))):
            return  # a new branch at HEAD: the tree does not change
        if sub in ("checkout", "restore") and args and any(a.lit == "--" for a in args):
            k = next(j for j, a in enumerate(args) if a.lit == "--")
            before = [a for a in args[:k]]
            if all((a.lit or "").startswith("-") and a.lit not in ("--source", "-s") for a in before) and args[k + 1:]:
                for a in args[k + 1:]:
                    if a.glob or a.lit is None or a.lit.startswith(":"):
                        self.ctx.writes.append((None, f"{self.where} (git {sub} -- {a.raw})", "write"))
                    else:
                        self.record_write(a, cwd if target is None else self.dir_of(target, cwd), f"git {sub} -- {a.raw}")
                return
        if sub in GIT_TREE:
            if sub == "clone":
                self.ctx.symlink = True  # a clone checks out the repository's symlinks
                pos, k = [], 0
                while k < len(args):
                    if args[k].lit in ("--depth", "--branch", "-b", "--origin", "-o", "--reference", "--reference-if-able",
                                       "--config", "-c", "--filter", "--jobs", "-j", "--template", "--separate-git-dir",
                                       "--shallow-since", "--shallow-exclude", "--server-option", "--bundle-uri"):
                        if args[k].lit in ("--config", "-c") and k + 1 < len(args):
                            kv = args[k + 1].lit
                            if kv is None or not git_setting_ok(kv.split("=", 1)[0], kv.split("=", 1)[1] if "=" in kv else "true"):
                                self.fail(f"runs git clone -c {args[k + 1].raw}, a setting that runs commands")
                        if args[k].lit in ("--template", "--separate-git-dir"):
                            self.fail(f"runs git clone {args[k].raw} DIR, which the check does not follow")
                        k += 2
                        continue
                    if (args[k].lit or "").startswith("--template=") and args[k].lit != "--template=":
                        self.fail(f"runs git clone {args[k].raw}, which loads hooks the check does not read")
                    if not args[k].raw.startswith("-"):
                        pos.append(args[k])
                    k += 1
                dest = pos[1] if len(pos) > 1 else None
                if dest is None:
                    self.ctx.writes.append((None, f"{self.where} (git clone)", "write"))
                else:
                    self.record_write(dest, cwd, "git clone")
                return
            if target is not None:
                self.record_write(target, cwd, f"git -C {target.raw} {sub}")
            else:
                self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (git {sub})", "write"))
            return
        self.fail(f"runs git {sub}, which is not on the id-token allowlist")

    def cmd_gh(self, c, words, cwd):
        args = [w.lit for w in words[1:]]
        if not args or args[0] is None:
            self.fail("runs gh with a subcommand the check cannot read")
            return
        if args[0] in ("extension", "ext", "alias", "codespace", "cs") or args[:2] == ["config", "set"]:
            self.fail(f"runs gh {args[0]}, which is not on the id-token allowlist")
            return
        if args[:2] in (["pr", "checkout"], ["pr", "co"], ["repo", "sync"]):
            self.ctx.writes.append((None, f"{self.where} (gh {args[0]} {args[1]})", "write"))
            return
        if args[:2] in (["release", "download"], ["run", "download"], ["repo", "clone"], ["gist", "clone"]):
            out = None
            for flag in ("-D", "--dir", "-O", "--output"):
                if flag in args and args.index(flag) + 2 <= len(args):
                    out = words[1 + args.index(flag) + 1]
            if args[1] == "clone":
                pos = [w for w in words[3:] if not w.raw.startswith("-")]
                out = pos[1] if len(pos) > 1 else None
            if out is None:
                self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (gh {args[0]} {args[1]})", "write"))
            else:
                self.record_write(out, cwd, f"gh {args[0]} {args[1]}")

    def cmd_az(self, c, words, cwd):
        args = [w.lit for w in words[1:]]
        safe_set = args[:2] == ["config", "set"] and all(a in ("extension.use_dynamic_install=no", "core.collect_telemetry=false", "core.only_show_errors=true") for a in args[2:] if a != ">/dev/null")
        if (args[:2] in (["extension", "add"], ["extension", "update"], ["config", "set"]) and not safe_set) or args[:1] == ["upgrade"]:
            self.fail(f"runs az {' '.join(a or '?' for a in args[:2])}, which installs or enables code at run time")
            return
        if any(a and a.startswith("download") for a in args):
            out = None
            for flag in ("--file", "-f", "--destination", "-d", "--path"):
                if flag in args and args.index(flag) + 2 <= len(args):
                    out = words[1 + args.index(flag) + 1]
            if out is None:
                self.ctx.writes.append((None, f"{self.where} (az download)", "write"))
            else:
                self.record_write(out, cwd, "az download")

    CURL_SHORT_VALUE = set("oDcKdHuXAebTwxrmEFCYyzUQPt")  # short options that take a value
    CURL_LONG_WRITE = {"--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr",
                       "--libcurl", "--etag-save", "--hsts", "--alt-svc"}

    def cmd_curl(self, c, words, cwd):
        here = None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root))
        i = 1
        while i < len(words):
            w = words[i]
            a = w.lit
            if a is None:
                if w.raw.lstrip('"').startswith("-"):
                    self.fail(f"runs curl {w.raw}, an option the check cannot read")
                i += 1
                continue
            if a.startswith("--"):
                name, _, attached = a.partition("=")
                if name in ("--config", "--output-dir", "--create-dirs"):
                    self.fail(f"runs curl {name}, which the check does not follow")
                if name in ("--remote-name", "--remote-name-all", "--remote-header-name"):
                    self.ctx.writes.append((here, f"{self.where} (curl {name})", "write"))
                if name in self.CURL_LONG_WRITE:
                    if attached or "=" in a:
                        self.fail(f"runs curl {a}, a write the check does not read; give the file as the next word")
                    elif i + 1 < len(words):
                        if words[i + 1].lit not in ("-", "/dev/null"):
                            self.record_write(words[i + 1], cwd, f"curl {name}")
                        i += 1
                i += 1
                continue
            if a.startswith("-") and len(a) > 1:
                k = 1
                while k < len(a):
                    ch = a[k]
                    if ch in ("O", "J"):
                        self.ctx.writes.append((here, f"{self.where} (curl -{ch})", "write"))
                    if ch in self.CURL_SHORT_VALUE:
                        if k + 1 < len(a):
                            value = Word(a[k + 1:], a[k + 1:], [], False, False)
                        elif i + 1 < len(words):
                            value = words[i + 1]
                            i += 1
                        else:
                            value = None
                        if ch == "K":
                            self.fail("runs curl -K, which the check does not read")
                        elif ch in ("o", "D", "c") and value is not None and value.lit not in ("-", "/dev/null"):
                            self.record_write(value, cwd, f"curl -{ch}")
                        break
                    k += 1
            i += 1

    def cmd_wget(self, c, words, cwd):
        args = [w.lit for w in words[1:]]
        out = None
        for i, a in enumerate(args):
            if a in ("-O", "--output-document") and i + 1 < len(args):
                out = words[i + 2]
        if out is not None:
            if out.lit != "-":
                self.record_write(out, cwd, "wget -O")
        else:
            self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (wget)", "write"))

    def cmd_sed(self, c, words, cwd):
        in_place = False
        scripts, files, explicit = [], [], False
        i = 1
        while i < len(words):
            a = words[i].lit
            if a in ("-e", "--expression") and i + 1 < len(words):
                scripts.append(words[i + 1])
                explicit = True
                i += 2
                continue
            if a is not None and (a in ("-f", "--file") or a.startswith(("--file=", "--expression="))):
                self.fail(f"runs sed {a}, a script the check does not read")
                return
            if a is not None and (a.startswith("--in-place") or re.fullmatch(r"-[nErsuz]*i\S*", a)):
                in_place = True
            elif a is not None and re.fullmatch(r"-[nErsuz]+|--(?:quiet|silent|regexp-extended|posix|separate|null-data|debug|sandbox)", a):
                pass
            elif a is not None and a.startswith("-"):
                self.fail(f"runs sed {a}, an option the check does not read")
                return
            elif not scripts and not explicit:
                scripts.append(words[i])
            else:
                files.append(words[i])
            i += 1
        for script in scripts:
            problem = sed_problem(script.lit)
            if problem:
                self.fail(f"runs sed with a script {problem} ({script.raw})")
        if in_place:
            for f in files:
                self.record_write(f, cwd, "sed -i")

    def cmd_awk(self, c, words, cwd):
        script, k = None, 1
        while k < len(words):
            if words[k].lit in ("-v", "-F"):
                k += 2
                continue
            if words[k].lit is not None and re.fullmatch(r"-v\S+=.*|-F\S+|--", words[k].lit):
                k += 1
                continue
            if (words[k].lit or words[k].raw).startswith("-"):
                self.fail(f"runs awk {words[k].raw}, an option the check does not read (only -v and -F)")
                return
            script = words[k]
            break
        if script is None or script.lit is None or re.search(r"\bsystem\s*\(|\|\s*getline|\bgetline\b|\|&|print[f]?\b[^;{}]*[|>]|@(?:load|include|namespace)", script.lit):
            self.fail(f"runs awk with a program that runs commands or writes files ({script.raw if script else ''})")

    cmd_gawk = cmd_mawk = cmd_awk

    def cmd_find(self, c, words, cwd):
        k = 1
        while k < len(words):
            w = words[k]
            if w.lit in ("-exec", "-execdir", "-ok", "-okdir"):
                end = next((j for j in range(k + 1, len(words)) if words[j].lit in (";", "+")), None)
                if end is None or end == k + 1:
                    self.fail(f"runs find {w.lit} in a form the check cannot read")
                    return
                self.command(c, words[k + 1:end], None if w.lit in ("-execdir", "-okdir") else cwd)
                k = end + 1
                continue
            if w.lit in ("-fprint", "-fprint0", "-fprintf", "-fls"):
                self.fail(f"runs find {w.lit}, which writes files the check does not follow")
            k += 1

    def writes_of(self, c, name, words, cwd):
        """Files a plain tool writes: tee FILE, cp/mv/install/ln … DEST, tar x, unzip, sort -o, gzip -d."""
        args = [w for w in words[1:]]
        lits = [w.lit for w in args]
        pos = [w for w in args if not (w.lit or w.raw).startswith("-")]
        if name == "tee":
            for w in pos:
                self.record_write(w, cwd, "tee")
        elif name in ("cp", "mv", "install", "ln"):
            dest = None
            for k, a in enumerate(lits):
                if a in ("-t", "--target-directory") and k + 1 < len(args):
                    dest = args[k + 1]
                elif a and a.startswith("--target-directory="):
                    dest = None
                    self.fail(f"runs {name} {a}, which the check does not read")
            if dest is None and len(pos) >= 2:
                dest = pos[-1]
            if dest is not None:
                self.record_write(dest, cwd, name)
                if name == "ln" and any(a and re.fullmatch(r"-\w*s\w*|--symbolic", a) for a in lits):
                    self.ctx.symlink = True
                if name == "cp" and any(a and (re.fullmatch(r"-\w*[sdPRra]\w*", a) or a in ("--archive", "--recursive", "--no-dereference", "--symbolic-link")) for a in lits):
                    srcs = pos[:-1]
                    if any(self.resolve(s, cwd, must_exist=False) is None or self.has_links(s, cwd) for s in srcs):
                        self.ctx.symlink = True
                if name == "mv":
                    self.ctx.symlink = True
        elif name == "tar":
            first = lits[0] if lits else ""
            extract = any(a and (a in ("--extract", "--get", "-x") or re.fullmatch(r"-?[a-zA-Z]*x[a-zA-Z]*", a)) for a in lits[:1]) or "--extract" in lits or any(a and re.fullmatch(r"-[a-zA-Z]*x[a-zA-Z]*", a) for a in lits)
            if extract or (first and re.fullmatch(r"[a-zA-Z]*x[a-zA-Z]*", first)):
                self.ctx.symlink = True
                dest = None
                for k, a in enumerate(lits):
                    if a in ("-C", "--directory") and k + 1 < len(args):
                        dest = args[k + 1]
                if dest is None:
                    self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (tar x)", "write"))
                else:
                    self.record_write(dest, cwd, "tar x")
            for k, a in enumerate(lits):
                if a in ("-f", "--file") and k + 1 < len(args) and not extract:
                    self.record_write(args[k + 1], cwd, "tar c")
        elif name == "unzip":
            if any(a in ("-l", "-t", "-Z", "-v") for a in lits):
                return
            self.ctx.symlink = True
            dest = None
            for k, a in enumerate(lits):
                if a == "-d" and k + 1 < len(args):
                    dest = args[k + 1]
            if dest is None:
                self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (unzip)", "write"))
            else:
                self.record_write(dest, cwd, "unzip")
        elif name == "sort":
            for k, a in enumerate(lits):
                if a in ("-o", "--output") and k + 1 < len(args):
                    self.record_write(args[k + 1], cwd, "sort -o")
        elif name == "gzip" and any(a in ("-d", "--decompress") for a in lits):
            self.fail("runs gzip -d, which writes files the check does not follow")
        elif name == "split":
            self.fail("runs split, which writes files the check does not follow")
        elif name == "truncate":
            pass

    def has_links(self, word, cwd):
        path = self.resolve(word, cwd, must_exist=False)
        if path is None:
            return True
        if os.path.islink(path):
            return True
        for top, dirs, files in os.walk(path):
            for n in dirs + files:
                if os.path.islink(os.path.join(top, n)):
                    return True
        return False


def scan_code(ctx, lang, code, where, path=None, github_script=False):
    """node or python code: no package manager, shell or path subprocess; no $GITHUB_ENV/$GITHUB_PATH write
    unless the file is reviewed; local imports are read too."""
    rel = os.path.relpath(path, os.path.realpath(ctx.root)) if path else None
    for problem in code_problems(lang, code, github_script, rel in CODE_EXEC_REVIEWED):
        ctx.fail(where, problem)
    if SYMLINK_CODE.search(code):
        ctx.symlink = True
    if CODE_ENV.search(code) and rel not in CODE_ENV_REVIEWED:
        ctx.fail(where, "code writes or names $GITHUB_ENV/$GITHUB_PATH (or exportVariable/addPath), which the check does not read")
    if lang == "node" and path:
        for m in LOCAL_IMPORT.finditer(code):
            target = os.path.normpath(os.path.join(os.path.dirname(path), m.group(1)))
            for cand in (target, target + ".js", target + ".mjs", target + ".cjs", os.path.join(target, "index.js")):
                if os.path.isfile(cand):
                    scan_file(ctx, cand, where, None, {}, "node")
                    break
            else:
                ctx.fail(where, f"node code imports {m.group(1)}, which is not a file in this repository")


def scan_file(ctx, path, where, cwd, env, runner, parse_=None, unreadable_=None):
    """Read a repo file as the command that runs it would. Returns (functions it defines, runs its arguments)."""
    rel = os.path.relpath(path, os.path.realpath(ctx.root))
    ctx.runs.append((rel, where))
    with open(path, encoding="utf-8", errors="replace") as handle:
        text = handle.read()
    if "\x00" in text or "\ufffd" in text:
        ctx.fail(rel, "is not a text file, so the check cannot read what it runs")
        return {}, False
    first = text.split("\n", 1)[0] if text.startswith("#!") else ""
    interp, args = shebang(first) if first and runner == "run" else ("", [])
    if runner == "python":
        lang = "python"
    elif runner == "node":
        lang = "node"
    elif runner != "run" or not first or interp in ("sh", "bash"):
        lang = "shell"
    elif interp == "node":
        lang = "node"
    elif re.fullmatch(r"python3?", interp):
        lang = "python"
    else:
        ctx.fail(rel, f"its #! line ({first!r}) names an interpreter the check does not allow")
        return {}, False
    if interp:
        if lang != "shell" and args:
            ctx.fail(rel, f"its #! line ({first!r}) passes options the check does not allow")
            return {}, False
        if lang == "shell" and args and not plain_shell(" ".join([interp] + args)):
            ctx.fail(rel, f"its #! line ({first!r}) passes shell options the check does not follow")
            return {}, False
    key = (path, lang, cwd if lang == "shell" else None, tuple(sorted((str(k), str(v)) for k, v in env.items())) if lang == "shell" else ())
    if key in ctx.seen:
        return ctx.seen[key]
    ctx.seen[key] = ({}, False)
    if lang != "shell":
        scan_code(ctx, lang, text, rel, path)
        result = ({}, False)
    else:
        result = check_text(ctx, text, rel, cwd, os.path.dirname(path), env)
    ctx.seen[key] = result
    return result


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


def env_in_temp(env):
    """A step env: that points GITHUB_ENV at a literal file under the runner's temp dir (a script's own output
    file, which the runner never reads), not at github.env."""
    v = str(env.get("GITHUB_ENV", ""))
    return bool(re.fullmatch(r"\$\{\{\s*runner\.temp\s*\}\}/[\w./-]+", v)) and ".." not in v


def env_checks(ctx, env, where):
    for k, v in env.items():
        if str(k) == "GITHUB_ENV" and env_in_temp({k: v}):
            continue
        if DANGER.match(str(k)) and (str(k), "" if v is None else str(v)) not in ENV_NEUTRAL:
            ctx.fail(where, f"env sets {k}, which changes what commands load or run")
        if re.fullmatch(r"GIT_CONFIG_KEY_\d+", str(k)):
            value = env.get("GIT_CONFIG_VALUE_" + str(k).rsplit("_", 1)[1])
            if "$" in str(v) or not git_setting_ok(str(v), None if value is None else str(value)):
                ctx.fail(where, f"env sets {k}={v}, a git setting that runs commands or the check cannot read")


def action_writes(ctx, uses, given, where):
    """Files a remote action may write into the workspace: download-artifact, cache, a checkout of another ref."""
    given = given if isinstance(given, dict) else {}
    name = uses.split("@", 1)[0].lower()

    def mark(value, what):
        value = str(value).strip()
        if re.match(r"^\$\{\{\s*runner\.temp\s*\}\}(?:/|$)", value) or re.match(r"^/tmp(?:/|$)", value):
            return
        if not value or value in (".", "./") or "${{" in value or "$" in value or value.startswith(("/", "~")):
            ctx.writes.append((None if value not in ("", ".", "./") else ".", f"{where} ({what})", "write"))
            return
        ctx.writes.append((os.path.normpath(value), f"{where} ({what})", "write"))

    if name in ("actions/download-artifact",):
        mark(given.get("path", "."), "download-artifact")
    elif name in ("actions/cache", "actions/cache/restore"):
        for p in str(given.get("path", "")).splitlines():
            if p.strip():
                mark(p, "cache")
    elif name == "actions/checkout":
        repo = str(given.get("repository", "")).strip()
        ref = str(given.get("ref", "")).strip()
        same = repo in ("", "${{ github.repository }}") or re.fullmatch(r"singleton-sd/\.github", repo)
        # this repository's own commits: a literal SHA, github.sha/workflow_sha, or a SHA an earlier job of
        # the workflow computed (needs.*); a ref from inputs or the event (a fork's branch) counts as a write
        pinned = ref == "" or re.fullmatch(r"[0-9a-f]{40}|\$\{\{\s*(?:github\.(?:sha|job_workflow_sha|workflow_sha)|needs\.[\w-]+\.outputs\.[\w-]+)\s*\}\}", ref)
        if not (same and pinned):
            mark(given.get("path", "."), f"checkout of {repo or 'this repository'}@{ref or 'default'}")


def scan_steps(ctx, steps, env, where, cwd, depth=0):
    for index, step in enumerate(steps or []):
        label = step.get("name") or step.get("uses") or f"step {index + 1}"
        swhere = f"{where} step '{label}'"
        own = env_of(step, swhere, ctx.findings)
        env_checks(ctx, own, swhere)
        senv = {**env, **own}
        scwd = os.path.join(ctx.root, str(step["working-directory"])) if step.get("working-directory") else cwd
        if scwd and "$" in scwd:
            scwd = None
        uses = str(step.get("uses") or "")
        given = step.get("with") if isinstance(step.get("with"), dict) else {}
        if uses.startswith("docker://"):
            ctx.fail(swhere, f"uses a container action ({uses}), which gets the OIDC request variables")
        elif uses and not uses.startswith("./"):
            if not re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", uses):
                ctx.fail(swhere, f"uses {uses}, which is not pinned to a commit SHA")
            if re.match(r"^actions/github-script@", uses):
                script = str(given.get("script") or "")
                scan_code(ctx, "node", script, swhere, None, True)
                if LOCAL_LOAD.search(script):
                    ctx.fail(swhere, "github-script loads local code, which the check does not follow")
            action_writes(ctx, uses, given, swhere)
        if step.get("shell") and not re.match(r"^(?:bash|sh)(?:\s|$)", str(step["shell"])):
            ctx.fail(swhere, f"shell {step['shell']!r} is not bash or sh, so the check cannot read its run:")
        elif step.get("shell") and not plain_shell(step["shell"]):
            ctx.fail(swhere, f"shell {step['shell']!r} passes options the check does not follow")
        if step.get("run") is not None and not isinstance(step["run"], (str, int, float)):
            ctx.fail(swhere, f"run is a {type(step['run']).__name__}, not a string, so the check cannot read it")
        elif step.get("run") is not None:
            # the runner pastes ${{ }} values into the text before the shell reads it: a value can close a
            # quote and add commands. Only paths the runner sets itself are read; pass anything else in env:
            for expr in re.findall(r"\$\{\{\s*(.*?)\s*\}\}", str(step["run"]), re.S):
                if expr not in ("github.workspace", "runner.temp"):
                    ctx.fail(swhere, f"pastes ${{{{ {expr} }}}} into its run: text; pass it in env: and use \"$NAME\"")
            check_text(ctx, str(step["run"]), f"{swhere} (run)", scwd, None, senv)
        if uses.startswith("./"):
            m = re.match(r"^\./(?:\.github-workflows-src/)?(actions/[A-Za-z0-9_-]+)/?$", uses)
            action = None
            if m:
                for name in ("action.yml", "action.yaml"):
                    if os.path.isfile(os.path.join(ctx.root, m.group(1), name)):
                        action = os.path.join(ctx.root, m.group(1), name)
            if action is None:
                ctx.fail(swhere, f"local action {uses} cannot be resolved")
                continue
            if depth >= 5:
                ctx.fail(swhere, f"local action {uses} is nested deeper than the check follows")
                continue
            ctx.runs.append((os.path.relpath(action, os.path.realpath(ctx.root)), swhere))
            with open(action, encoding="utf-8") as handle:
                runs = (yaml.safe_load(handle) or {}).get("runs") or {}
            if runs.get("using") != "composite":
                ctx.fail(swhere, f"local action {uses} is not composite ({runs.get('using')})")
                continue
            scan_steps(ctx, with_inputs(runs.get("steps"), step.get("with"), action, swhere, ctx.findings), senv,
                       f"{os.path.relpath(action, ctx.root)} (from {where})", ctx.root, depth + 1)


def conflicts(mark, run):
    if mark is None or mark == ".":
        return True
    return run == mark or run.startswith(mark + "/") or mark.startswith(os.path.dirname(run) + "/") if os.path.dirname(run) else run == mark or run.startswith(mark + "/")


def scan_job(root, path, doc, name, job, findings):
    where = f"{os.path.relpath(path, root)}: job '{name}'"
    ctx = Ctx(root, findings)
    container = job.get("container")
    image = container.get("image") if isinstance(container, dict) else container
    if image and not DIGEST.search(str(image)):
        ctx.fail(where, f"container image {image!r} not pinned by @sha256 digest")
    wenv = env_of(doc, f"{os.path.relpath(path, root)}: workflow", findings)
    jenv = env_of(job, where, findings)
    env_checks(ctx, wenv, f"{os.path.relpath(path, root)}: workflow")
    env_checks(ctx, jenv, where)
    env = {**wenv, **jenv}
    cwd = root
    for label, defaults in (("workflow defaults.run", doc.get("defaults")), ("defaults.run", job.get("defaults"))):
        run = (defaults or {}).get("run") or {}
        if run.get("shell") and not (re.match(r"^(?:bash|sh)(?:\s|$)", str(run["shell"])) and plain_shell(run["shell"])):
            ctx.fail(where, f"{label}.shell {run['shell']!r} is not plain bash or sh, so the check cannot read run:")
        if run.get("working-directory"):
            wd = str(run["working-directory"])
            cwd = None if "$" in wd else os.path.join(root, wd)
    scan_steps(ctx, job.get("steps"), env, where, cwd)
    for run, rwhere in dict.fromkeys(ctx.runs):
        for mark, wwhere, _ in ctx.writes:
            if conflicts(mark, run):
                ctx.fail(rwhere, f"runs or reads {run}, which this job may write ({wwhere})")
                break
    if ctx.symlink and ctx.mount:
        ctx.fail(where, "mounts $RUNNER_TEMP into a container and makes a symlink (in a step, script or code it runs)")


def main(root, paths):
    root = os.path.realpath(root)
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
        print("An id-token job may run only commands on the allowlist in scripts/id-token-jobs.py, digest-pinned "
              "containers with no environment, and repo files no step of the job writes (.github#209, .github#276).")
        return 1
    print(f"OK every id-token job runs only allowlisted commands ({len(paths)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
