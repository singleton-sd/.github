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
   repository is an error, not a pass: any path in command position (./x,
   dir/file, /abs, ~/x, $VAR/x; also after ( ` { $( and if/elif/then/do,
   time -p and timeout -k) that names no file here, except a system tool
   (/bin, /usr/bin, /usr/local/bin, not a .sh/.js/.py there) or
   <dir>/node_modules/.bin/<name>. A relative path is resolved from the
   directory a cd before it left; a cd the check cannot follow (a variable,
   ~, bare cd, popd, a cd inside ( )) leaves none, so the path fails. node
   (also tsx, ts-node) with a file other than .js/.mjs/.cjs/.ts/.mts/.cts,
   python with a file other than .py, and deno run, fail. A file is read as the command that runs it
   reads it: bash, sh and source as shell, node and python as code, and a
   file run directly by the interpreter its #! line names after env and -S
   (shell when it has none); any other interpreter (npx, bun, deno, ruby,
   ...), one outside /bin and /usr/bin, an env option or PATH= the check
   does not model, a #! that loads code (--require) or passes shell options
   the check does not follow (--rcfile) fails. A run: that is not a string
   fails. "${cmd[@]}" as the command word passes only when every cmd=( … )
   is one line starting with a literal word. Each call to a local composite action,
   and each env: a shell file is read with, is read again. eval and sh -c
   read what an env: value holds (also with options or -- before the
   string), and fail when what they evaluate holds a $VAR, $( or backtick
   the check cannot read. A $VAR (quoted when env: or the text sets it),
   ${VAR:-} and other expansions, $( or backtick as the command word fails,
   and so does a ${{ }} in command position. Comment lines are dropped, then a
   backslash-newline is removed, as bash does. A path the job writes (>,
   curl -o, tee, cp/mv/install/rsync, also into a directory or in an earlier
   step) and then runs fails, and so does any repo path run after an in-place
   edit or unpack (sed -i, patch, git apply/checkout, tar x, unzip, curl -O).
   node < file and bash <<< "…" fail, and so do perl,
   ruby, php, pwsh, java, bun, nodejs and pythonX.Y in command position. A
   <dir>/node_modules/.bin/<name> is exempt only after npm ci --prefix <dir>
   in the job (git clone into it counts as a write). A quoted literal path
   ("./x", '/tmp/x') as the command is resolved; an escaped or partly quoted
   one fails. A variable the text sets itself is not read from env:. Quotes,
   comments and $( ) are tracked across lines as bash does; (( )) and
   one-line NAME=( … ) arrays are not commands; a cd inside a ( ) on one
   line moves nothing after it. A write or in-place change counts only for
   what runs after it (in a loop, for all
   of it; a run in a function body, after every write in the text; for code run through sh -c,
   eval or $VAR, every write in the text). A wrapper or tool named by its
   /usr/bin path is read as the bare name; git options before the
   subcommand and sed -i after other options are seen. Here-doc bodies (unless piped to or read by a shell)
   and multi-line arrays are data; one piped to node, tsx or python is read
   as code, and one piped to another interpreter fails. Command position also follows sudo and
   env with their options, command, nice, stdbuf, xargs (-I {}), find -exec
   and case arms (setsid, ionice, doas too; env -C, sudo -D and -execdir
   fail). A whole line echo "NAME=value" >> "$GITHUB_ENV" (no quote,
   backslash or backtick in the value) gives later steps NAME; PATH,
   BASH_ENV, LD_*, PYTHON*, GIT_* and a NODE_OPTIONS holding $ fail, and so
   does any other shell write to $GITHUB_ENV or $GITHUB_PATH (printf, tee,
   a copy of the path in another variable) and github-script's
   core.exportVariable/addPath. In a called file such a copy is not
   followed, and a write from node or python code is not read (.github#271).
   A quoted "$VAR" as the command fails unless env: or such a write gives it
   a value the check reads, and the job writes that name only once (not
   twice, not from a called file) and runs no node/python code that names
   $GITHUB_ENV after it. $GITHUB_WORKSPACE in a value counts as expanded
   only when the shell wrote it (never in env:). A command piped into a shell
   (echo … | bash) and a backslash-escaped command word (\npx) fail.
   cp -a/-P/-R/-r, rsync -a and mv count as making a symlink unless they copy a
   literal repo path with none in it.
   These also fail: deno in any form, env -S, an npm:, jsr: or URL import in
   node code, @actions/exec loaded or called with a non-literal command, a
   node/python call with an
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


WRAPPERS = {"sudo", "env", "command", "nice", "stdbuf", "xargs", "timeout", "nohup", "exec", "setsid", "ionice", "doas"}


def piped_fetch(line):
    """curl|wget piped, at any later stage, to a shell or interpreter (also via sudo, env, nice, xargs, ...)."""
    for command in re.split(r"&&|\|\||[;&]", line):
        fetched = False
        for stage in command.split("|"):
            words = stage.split()
            # wrappers, their options (and option values), VAR=value
            wrapped = False
            while words and (words[0] in WRAPPERS or words[0].startswith("-") or re.match(r"\w+=", words[0])
                             or (wrapped == "timeout" and re.fullmatch(r"[\d.]+[smhd]?", words[0]))):
                if words[0] in WRAPPERS:
                    wrapped = words[0]
                short = {"xargs": "ILPnsdEa", "timeout": "sk", "stdbuf": "oei", "nice": "n", "ionice": "cnp"}.get(wrapped, "ugCDhpUrt")
                takes = re.fullmatch(rf"-[{short}]|--(?:user|group|chdir|unset|adjustment|arg-file|max-args|max-lines|max-procs|delimiter|signal|kill-after)", words[0])
                words = words[2:] if takes else words[1:]
            if not words:
                continue
            base = words[0].rsplit("/", 1)[-1]
            if base in ("curl", "wget"):
                fetched = True
            elif fetched and (base in RUNS_STDIN or base in ("nodejs", "tsx", "ts-node")) and not (
                len(words) > 1 and words[1] in ("-c", "-e", "-m") and wrapped != "xargs"
            ):
                return stage.strip()
    return None
DOCKER = re.compile(r"(?:^|(?<=[\s;&|(`=]))(?:[\w./-]*/)?(docker-compose|docker|podman|nerdctl|buildah)(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:(?:container|image)\s+)?([\w-]+)")
DOCKER_READ = {"pull", "logs", "rm", "stop", "kill", "ps", "ls", "inspect", "wait", "version", "info", "images"}
DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")
# Words that may come before a command: if/while, !, env, time, sudo, exec,
# timeout N, nohup and VAR=value assignments.
# Also sudo/env options (sudo -u root, env -i), command, nice, stdbuf, xargs and their options.
# An option that takes a value (short, attached or not; long with = or a space), else any other option.
def opts(short, long):
    return rf"(?:\s+-[A-Za-z]*[{short}]\s*(?!-)\S+|\s+--(?:{long})(?:=|\s+)\S+|\s+-\S+)*"


WRAP = (
    r"sudo" + opts("ugCDhpUrtTR", "user|group|chdir|close-from|host|prompt|role|type|other-user|chroot|command-timeout")
    + r"|env" + opts("uC", "unset|chdir") + r"|nice" + opts("n", "adjustment") + r"|stdbuf" + opts("oei", "input|output|error")
    + r"|ionice" + opts("cnp", "class|classdata|pid") + r"|doas" + opts("uC", "user") + r"|command(?:\s+(?:-p|--))*|setsid(?:\s+-\S+)*"
)
XARGS_OPTS = opts("ILPnsdEa", "max-args|arg-file|delimiter|max-lines|max-procs|eof|replace|max-chars|process-slot-var")
# Wrappers that run the command in another directory: the check does not follow them.
# env's and sudo's own options, up to the first word that is neither an option nor NAME=value (the command).
ENV_OPTS = (
    r"(?:^|[\s;&|(`])(?:/(?:usr/(?:local/)?)?bin/)?env"
    r"(?:\s+-[A-Za-z]*u\s*(?!-)\S+|\s+(?:\"[^\"]*\"|'[^']*')|\s+--unset(?:=|\s+)\S+|\s+-[A-BD-RT-Za-z0-9]+|\s+--(?!chdir|split-string)[\w-]+(?:=\S*)?|\s+\w+=\S*)*?\s+"
)
SUDO_OPTS = (
    r"(?:^|[\s;&|(`])(?:/(?:usr/(?:local/)?)?bin/)?sudo"
    r"(?:\s+-[A-Za-z]*[ugChprtTR]\s*(?!-)\S+|\s+-[A-CE-Za-z]+|\s+--(?!chdir)[\w-]+(?:=\S*)?)*?\s+"
)
CHDIR = re.compile(ENV_OPTS + r"(?:-\w*C|--chdir)|" + SUDO_OPTS + r"(?:-\w*D|--chdir)|\s-(?:execdir|okdir)\b")
PREFIX = (  # a wrapper may be named by its /usr/bin path
    r"(?:(?:if|elif|while|until|!|[A-Za-z_][A-Za-z0-9_]*=\S*|(?:/(?:usr/(?:local/)?)?s?bin/)?(?:time(?:\s+-p)?|exec|nohup"
    r"|timeout(?:\s+-[sk]\s*\S+|\s+--(?:signal|kill-after)(?:=|\s+)\S+|\s+-\w+|\s+--[\w-]+(?:=\S*)?)*\s+\S+"
    r"|xargs" + XARGS_OPTS + r"|" + WRAP + r"))\s+)*"
)
# A case arm (x) ./run;; on its own line, after "in" or after ;; ;& ;;&, with (a) and a | b patterns)
# and find -exec/-execdir/-ok also start a command.
ARM = r"\(?[^\s()|;]+(?:\s*\|\s*[^\s()|;]+)*\s*\)"
CMD_START = (
    r"(?:^|[;&|(`]|(?<!\$)\{|\b(?:then|do|else)(?![\w./-])|^\s*" + ARM + r"|\bin\s+" + ARM + r"|;;?&?\s*" + ARM
    + r"|\s-(?:exec|execdir|ok|okdir))\s*" + PREFIX
)
CALL = re.compile(CMD_START + r"(?:/(?:usr/(?:local/)?)?bin/(?:env\s+)?)?(bash|sh|source|\.|node|python3?|tsx|ts-node|deno\s+run)((?:\s+-\S+)*)\s+(\"(?:\$\([^)]*\)|[^\"])*\"|\S+)")
LOADS = re.compile(r"(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|-m)(?:[\s=]|$)")
# Any relative path in command position (`./scripts/setup`, `node_modules/.bin/tool`, `x/y.cjs`).
# A path in command position. ./x, ../x and node_modules/x must resolve; a bare dir/file or a
# workspace path is followed only when it names a file here (a list item, or a tool an allowlisted
# npm ci installed).
NODE_EXT = (".mjs", ".js", ".cjs", ".ts", ".mts", ".cts")
WORKSPACE = r"(?:\$\{?GITHUB_WORKSPACE\}?/|\$\{\{\s*github\.workspace\s*\}\}/)"
DIRECT = re.compile(
    CMD_START + r"((?:\./|\.\./|node_modules/|/|~/|" + WORKSPACE + r"|\$\{?[A-Za-z_]\w*\}?/)[\w./-]*[\w.-]|(?:[\w.-]+/)+[\w.-]+)(?=[\s;&|)`}<>]|$)"
)
# What may run without resolving here: a system tool, or a bin an allowlisted install put in node_modules.
# cd/pushd and their operand (read on quote-masked lines; the operand is taken from the raw line).
CD = re.compile(CMD_START + r"(cd|pushd|popd)\b(?:\s+-[LPe]+)*\s*([^\s;&|)]*)")
# Where a step writes a file: > and >>, curl -o / wget -O / --output, tee, and the last word of cp/mv/install/ln.
WRITE_TO = re.compile(
    r"""(?:>{1,2}\|?|(?:^|\s)(?:-[A-Za-z]*[oO]|--output(?:-document)?)(?:=|\s*)|\btee(?:\s+-a)?\s+)\s*["']?([^\s"';&|<>()]+)"""
)
COPY_TO = re.compile(r"(?:^|[;&|(]\s*|\s)(?:sudo\s+)?(?:cp|mv|install|ln|rsync)\b((?:\s+(?![0-9]*>)[^\s;&|<>]+)+)")
GIT = r"git(?:\s+-[Cc]\s*\S+|\s+--[\w-]+(?:=\S+)?)*\s+"  # git -C dir / -c k=v / --git-dir=x <subcommand>
# Commands that change files in place or unpack them: a step running a repo path after one of these fails.
IN_PLACE = re.compile(
    CMD_START + r"(?:/(?:usr/(?:local/)?)?s?bin/)?(?:sed\b[^;&|\n]*?\s(?:-[A-Za-z]*i\S*|--in-place)(?=[\s=]|$)|tar\s+x\w*(?=\s|$)|tar\b[^;&|\n]*?\s(?:-[A-Za-z]*x[A-Za-z]*|--extract|--get)(?=\s|$)"
    r"|" + GIT + r"(?:switch|reset|rebase|submodule|worktree)\b|gh\s+(?:pr\s+checkout|release\s+download|run\s+download)\b|perl\s+(?:-\S+\s+)*-\w*i|patch(?=\s|$)|" + GIT + r"(?:apply|am|restore|pull|merge|cherry-pick)\b"
    r"|" + GIT + r"checkout\b(?!\s+-[bB]\s+(?:[\w./-]+|\x22_*\x22)\s*(?:$|[;&|)]))|" + GIT + r"stash\b(?!\s+(?:list|show)\b)"  # not checkout -b NAME (literal or quoted: one word), stash list
    r"|tar\s+-?\w*x|unzip\b(?!\s+-[lZt]\b)|curl\b[^;&|\n]*(?:\s-\w*O|--remote-name)\b|wget\b(?![^;&|\n]*\s-\w*O))"
)
SYSTEM_BIN = re.compile(r"/(?:usr/(?:local/)?)?s?bin/[\w.-]+")
# A <prefix>/node_modules/.bin/<name> (npm ci --prefix tools); a bare node_modules/.bin/x must resolve.
INSTALLED_BIN = re.compile(r"(?:(?:\$\{?GITHUB_WORKSPACE\}?|\$\{\{\s*github\.workspace\s*\}\}|(?!\.{1,2}/)[\w.-]+)/)+node_modules/\.bin/[\w.-]+")
SCRIPT_EXT = (".sh", ".bash") + NODE_EXT + (".py",)
EXPR_CMD = re.compile(CMD_START + r"\$\{\{")
# An unquoted $VAR as the command word (word-splitting runs what it holds).
VAR_WORD = r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"  # "$@" in a wrapper runs the script's own args: not here
# ${X:-}, ${X%y} as the command word are unreadable; ${#X} is a number and "${cmd[@]}" runs an array
# whose words are read where it is set (cmd=(npm ci) puts npm in command position).
EXPANSION = r"\$\{(?!#)(?![A-Za-z_]\w*\[[@*]\]\})[^}]*\}"
ARRAY_CMD = re.compile(CMD_START + r"(?<![\w+]=\()\"?\$\{([A-Za-z_]\w*)\[[@*]\]\}\"?(?=[\s;&|)]|$)")
VAR_CMD = re.compile(CMD_START + r"(?:" + VAR_WORD + r"|" + EXPANSION + r")(?=[\s;&|)`}]|$)")  # ${X:-}, ${X%y}: unreadable  # read on clean() lines
SUBST_CMD = re.compile(CMD_START + r"(?:\$\(|`)")  # read on clean() lines
# A quoted word as the command: only at a plain command start (quotes kept, so no ( or { inside a string).
QUOTED_START = CMD_START + r"\""
# A quoted ("./x", '/tmp/x', "${GITHUB_WORKSPACE}/x") or backslash-escaped (\./x) path as the command word.
QUOTED_PATH = re.compile(CMD_START + r"""(["'])((?:\.{0,2}/|~/|\$\{?\w+\}?/|[\w.-]+/)[^"'`]*)\1(?=[\s;&|)<>]|$)""")
ODD_PATH = re.compile(CMD_START + r"""(\\\.{0,2}/\S*|\$\{?\w+\}?/[^\s"'\\]*["'\\]\S*|[\w.~/-]*/[\w.-]*(?:\\|["'][^\s"']*["'])\S*|["']_*["']/\S*)""")
# What may come before a case pattern on its line: nothing, `in`, or the ;; ;& ;;& that ends an arm,
# then other patterns of the same arm (a | b).
CASE_BEFORE = r"(?:.*\bcase\b.*\bin\b\s*|.*(?:;;&?|;&)\s*)?\s*\(?(?:\s*[^\s|;&()]+\s*\|)*\s*"
# Interpreters the check does not model, given a file or code.
OTHER_INTERP = re.compile(CMD_START + r"(?:/\S*/)?(python\d+\.\d+|python2|nodejs|perl|ruby|php|pwsh|powershell|java|bun|lua|Rscript)(?=\s|$)")
# Not a case pattern ("$x" | "$y") ...): a quoted word followed by | or ) is not the command.
QUOTED_CMD = re.compile(QUOTED_START + r"(?:\$\{\{|\$\(|(?:" + VAR_WORD + r"|" + EXPANSION + r")\"(?=[\s;&|]|$)(?!\s*(?:\|[^;&|][^;&]*)?\)))")
SH_BARE = re.compile(
    r"(?:(?:^|[;&|(`]|\b(?:then|do|else)(?![\w./-]))\s*(?:[A-Za-z_]\w*=\S*\s+)*eval|\b(?:bash|sh)\b(?:\s+-[^\sc]\S*)*\s+-[a-z]*c[a-z]*)(?:\s+-\S*)*\s+"
    r"(\$\(|`|\$\{?([A-Za-z_]\w*|[0-9@*])\}?|([^\s'\"$`;&|\\-][^;&|\n]*))"  # $VAR, $(, `, or a bare word and its args
)
HEREDOC_ANY = re.compile(r"^([^\n]*?)<<-?\s*['\"]?(\w+)['\"]?([^\n]*)\n(.*?)\n\s*\2\s*$", re.S | re.M)
INLINE = re.compile(r"\b(python3?|node|tsx|ts-node)\b(?:\s+(?!-[cep]\s|--eval\s|--print\s)-\S+)*\s+(?:-[cep]|--eval|--print)\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
SH_INLINE = re.compile(r"(?:\b(?:bash|sh)\b(?:\s+-[^\sc]\S*)*\s+-[a-z]*c[a-z]*|\beval)(?:\s+-\S*)*\s+('([^']*)'|\"((?:[^\"\\]|\\.)*)\")", re.S)
HEREDOC = re.compile(r"\b(python3?|node|tsx|ts-node)\b[^\n]*<<-?\s*['\"]?(\w+)['\"]?[^\n]*\n(.*?)\n\s*\2\s*$", re.S | re.M)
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
# A backslash-escaped character outside quotes comes first, so `It\'s` opens no quote.
# Making a symlink, in shell or code; with a $RUNNER_TEMP mount anywhere in the job it fails (read job-wide).
SYMLINK = re.compile(
    r"(?:^|[\s;&|(`'\"/])(?:ln\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic)|cp\s+(?:[^;&|\n]*\s)?(?:-\w*s\w*|--symbolic-link)"
    r"|tar\s+-?\w*x\w*|unzip|mount\s+(?:[^;&|\n]*\s)?(?:--bind|--rbind|-\w*B))(?=\s|$)"
    r"|\bsymlink(?:Sync)?\s*\(|\bos\.symlink\s*\(|\.symlink_to\s*\(",
    re.M,
)
# Copies and moves that keep a symlink as a symlink: fine only from a literal repo path that holds none.
KEEP_LINKS = re.compile(
    CMD_START + r"(?:cp\s+(?:-\S+\s+)*-\w*[aPdRr]\w*|cp\s+(?:-\S+\s+)*--(?:archive|no-dereference|recursive)|rsync\s+(?:-\S+\s+)*-\w*[al]\w*"
    r"|rsync\s+(?:-\S+\s+)*--(?:archive|links)|mv)((?:[ \t]+-\S+)*)((?:[ \t]+[^\s;&|<>]+)+)"
)
TEMP_MOUNT = re.compile(r"(?:-v|--volume|--mount)[\s=]*[\"']?[^\s\"']*\$\{?RUNNER_TEMP")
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


def code_problems(lang, code, github_script=False):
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
    return out


def join_lines(text, sep="", balance=False):
    """Join backslash-newlines as bash does (not an escaped \\), splitting on \n only. A comment line
    neither continues nor is continued: `cmd \\` then `# note` ends cmd there, as `cmd # note` would."""
    out, buf = [], None
    stack = []  # open quotes and $( contexts carried across lines: "'", '"', "$'" (ANSI-C) or "("
    heredoc, hbuf = None, None  # a here-doc body is data: its quotes are not tracked (a shell fed it joins its lines)
    pending, quoted_doc = None, False  # a here-doc whose body starts once the opening command line ends
    for line in text.split("\n"):
        if heredoc is not None:
            # <<EOF: the shell joins body lines before it looks for EOF; <<'EOF': the first EOF line ends it
            if (hbuf is None or quoted_doc) and line.strip() == heredoc:
                if hbuf is not None:
                    out.append(hbuf)
                    hbuf = None
                out.append(line)
                heredoc = None
                continue
            # a shell fed the body joins its lines either way (a comment continues nothing)
            cont = re.search(r"(?<!\\)(?:\\\\)*\\$", line) and not re.search(r"(?:^|\s)#", line)
            hbuf = (line[:-1] if cont else line) if hbuf is None else hbuf + sep + (line[:-1] if cont else line)
            if not cont:
                out.append(hbuf)
                hbuf = None
            continue
        top = stack[-1] if stack else None
        opened = {"'": "'", '"': '"', "$'": "'"}.get(top)  # balance: a line inside a string gets that quote at both ends
        if opened is None and line.lstrip().startswith("#"):
            if buf is not None:
                out.append(buf)
                buf = None
            continue
        i, comment = 0, False
        while i < len(line):
            c, top = line[i], (stack[-1] if stack else None)
            if top == "'":
                if c == "'":
                    stack.pop()
            elif c == "\\":
                i += 1
            elif top == "$'":
                if c == "'":
                    stack.pop()
            elif c == "$" and line[i + 1:i + 2] == "'" and top != '"':
                stack.append("$'")
                i += 1
            elif c == "$" and line[i + 1:i + 2] == "(":
                stack.append("(")
                i += 1
            elif top == '"':
                if c == '"':
                    stack.pop()
            elif c in "'\"":
                stack.append(c)
            elif top == "(" and c == "(":
                stack.append("(")
            elif top == "(" and c == ")":
                stack.pop()
            elif c == "#" and (i == 0 or line[i - 1] in " \t;&|()<>"):
                comment = True  # a trailing comment: its backslash continues nothing
                break
            elif c == "<" and top in (None, "(") and not pending:
                h = re.match(r"<<-?\s*(['\"]?)([A-Za-z_]\w*)\1", line[i:])
                if h and line[i + 2:i + 3] != "<" and line[:i].count("((") <= line[:i].count("))"):  # not $(( n << s ))
                    pending, quoted_doc = h.group(2), bool(h.group(1))
                    i += len(h.group(0)) - 1
            i += 1
        top = stack[-1] if stack else None
        quote = {"'": "'", '"': '"', "$'": "'"}.get(top)
        cont = not comment and top != "'" and re.search(r"(?<!\\)(?:\\\\)*\\$", line)
        piece = line[:-1] if cont else line
        if buf is None:
            start = opened
        buf = piece if buf is None else buf + sep + piece
        if not cont:
            # a line that starts inside a string ("first⏎src/foo is missing") is not a command start: _"…"
            out.append(("_" + start if start else "") + buf + (quote or "") if balance else buf)
            buf = None
            heredoc, pending = pending, None  # cat <<EOF \ (next line) >x: the body starts after the whole command
    for rest in (buf, hbuf):
        if rest is not None:
            out.append(rest)
    return out


def lines(text):
    """Comment lines dropped, continuations joined; quotes kept."""
    return join_lines(text, " ", balance=True)


def unquote(m):
    s = m.group(0)
    if s[0] == "\\":
        return s  # an escaped character, not a quote
    inner = s[1:-1]
    if s[0] == '"' and ("$(" in inner or "`" in re.sub(r"\\.", "", inner)):  # \` is a literal backtick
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
    if "$" in path or path.startswith(("/", "~")) or base is None:
        return None
    full = os.path.realpath(os.path.join(base, path))
    if not full.startswith(os.path.realpath(root) + os.sep) or not os.path.isfile(full):
        return None
    return full


def mark(text, seen, root=None, cwd=None):
    """Note, job-wide, that something makes a symlink or mounts $RUNNER_TEMP."""
    if SYMLINK.search(text):
        seen.add(("symlink",))
    for m in KEEP_LINKS.finditer(text):
        for src in m.group(2).split()[:-1]:  # every operand but the destination
            src = src.strip("\"'")
            base = cwd or root
            literal = root and re.fullmatch(r"[\w.][\w./-]*", src)
            full = os.path.realpath(os.path.join(base, src)) if literal else None
            inside = full and full.startswith(os.path.realpath(root) + os.sep) and os.path.exists(full) and not os.path.islink(os.path.join(base, src))
            links = inside and any(os.path.islink(os.path.join(d, n)) for d, ds, fs in os.walk(full) for n in ds + fs)
            if not inside or links:
                seen.add(("symlink",))
    if TEMP_MOUNT.search(text):
        seen.add(("mount",))


def env_redirected(env):
    """A step env: that points GITHUB_ENV at a literal file under the runner's temp dir (not github.env)."""
    return bool(re.fullmatch(r"\$\{\{\s*runner\.temp\s*\}\}/[\w./-]+", str(env.get("GITHUB_ENV", ""))) and ".." not in str(env.get("GITHUB_ENV")))


def env_problems(text, env, in_file=False):
    """$GITHUB_ENV and $GITHUB_PATH set what later steps run: only the plain echo form is read. In a called
    file, a copy of the path in another variable (azure-kv-read.sh's TARGET_FILE) is not followed."""
    out = []
    alias = "" if in_file else r"|[A-Za-z_]\w*=[\"']?\$\{?GITHUB_(?:ENV|PATH)"
    redirected = env_redirected(env)
    for line in lines(text):
        if not re.search(r"GITHUB_(?:ENV|PATH)\b|\b(?:exportVariable|addPath)\b", line):
            continue
        m = ENV_WRITE.match(line)
        if m:
            if redirected:
                continue
            name, value = m.group(1), m.group(2)
            if ENV_DANGER.match(name) or (name in ("NODE_OPTIONS",) and ("$" in value or LOADS.search(value))):
                out.append(f"sets {name} for later steps, which changes what they run")
            continue
        if re.search(r"GITHUB_PATH\b", line) and re.search(r">|\btee\b|\bof=|\b(?:cp|mv|dd|install)\b" + alias, line):
            out.append(f"adds to $GITHUB_PATH ({line.strip()!r}), which changes what later steps run")
        elif re.search(r"GITHUB_ENV\b", line) and re.search(r">|\btee\b|\bof=|\b(?:cp|mv|dd|install)\b" + alias, line):
            if not (redirected and re.fullmatch(r"\s*:?\s*>\s*\"?\$\{?GITHUB_ENV\}?\"?\s*", line)):
                out.append(f"writes $GITHUB_ENV in a form the check cannot read ({line.strip()!r}); only echo \"NAME=value\" >> \"$GITHUB_ENV\" is read")
        elif re.search(r"\b(?:exportVariable|addPath)\s*\(", line):
            out.append("sets env or PATH for later steps (core.exportVariable/addPath), which the check cannot read")
    return out


def assigns(name, text):
    """The text sets NAME itself (NAME=, export NAME=, for NAME in, read NAME, printf -v NAME)."""
    return bool(re.search(rf"(?:^|[\s;&|(]|export\s+|local\s+|declare\s+(?:-\w+\s+)*){name}\+?=|\bfor\s+{name}\s+in\b"
                          rf"|\bread\b[^;&|\n]*\s{name}\b|\bprintf\s+-v\s+{name}\b", text, re.M))


def timeout_duration(before):
    """True when the next word after `before` is timeout's DURATION, not its command."""
    words = before.split()
    if "timeout" not in words:
        return False
    rest = words[len(words) - 1 - words[::-1].index("timeout") + 1:]
    while rest and rest[0].startswith("-"):
        rest = rest[2:] if rest[0] in ("-k", "-s") else rest[1:]
    return not rest


def no_arrays(line, run=()):
    """Blank (( arithmetic )), and the words of a one-line NAME=( … ) array, same length, so neither reads as a
    command; a $( … ) or `…` inside either runs, so it stays."""
    def blank(text, fill):
        return re.sub(r"\$\([^()]*\)|`[^`]*`|[^$`]+|[$`]", lambda p: p.group(0) if len(p.group(0)) > 1 and p.group(0)[0] in "$`" and p.group(0)[:2] != "$$" else fill * len(p.group(0)), text)

    line = re.sub(r"\(\((?:[^()]|\([^()]*\))*\)\)", lambda m: "  " + blank(m.group(0)[2:-2], " ") + "  ", line)
    return re.sub(
        r"(?<![\w])(\w+)(\+?=)\(((?:[^()]|\$\([^()]*\))*)\)",
        lambda m: m.group(0) if m.group(1) in run else m.group(1) + m.group(2) + "_" + blank(m.group(3), "_") + "_",
        line,
    )


def land(path, at, root):
    """Where a written path lands: (path as written, normalised full path)."""
    path = re.sub(r"^(?:\$\{?(?:GITHUB_WORKSPACE|PWD)\}?|\$\{\{\s*github\.workspace\s*\}\})/", "", path.strip("\"'"))
    return path, os.path.normpath(path if os.path.isabs(path) else os.path.join(at if at is not None else root, path))


def scan_text(root, text, env, where, cwd, script_dir, seen, findings, prior=None):
    if script_dir is not None:  # a called file's echo "N=…" >> "$GITHUB_ENV": later steps' N is not read
        for line in lines(text):
            w = ENV_WRITE.match(line)
            if w:
                seen.add(("env-write", w.group(1)))
    for problem in env_problems(text, env, script_dir is not None):
        findings.append(f"{where}: {problem}")
    # bash never continues a comment line, so drop those first; then remove each backslash-newline
    # (not an escaped \\ at a line end), as bash does before it reads the line.
    text = "\n".join(join_lines(text))
    mark(text, seen, root, cwd)
    for m in INLINE.finditer(text):
        code = m.group(3) if m.group(3) is not None else m.group(4).replace('\\"', '"')
        for problem in code_problems("node" if m.group(1) in ("tsx", "ts-node") else m.group(1), code):
            findings.append(f"{where}: {problem}")

    evaluated, single = [], []
    for m in SH_INLINE.finditer(text):
        code = m.group(2) if m.group(2) is not None else re.sub(r"\\([\\\"$`])", r"\1", m.group(3))  # eval "\$CMD" evaluates $CMD
        if m.group(2) is not None:
            single.append(code)  # '…': expanded by the shell that runs it, so read as shell text
        else:
            evaluated.append(expand(code, {k: v for k, v in env.items() if not assigns(k, text)}))  # eval "$CMD": read what CMD holds
    for m in SH_BARE.finditer(text):  # eval $CMD, bash -c $CMD
        if m.group(3) is not None:
            evaluated.append(m.group(3))  # eval ./x, bash -c ./x
        else:
            known = m.group(2) is not None and not assigns(m.group(2), text)
            evaluated.append(str(env.get(m.group(2), m.group(1))) if known else m.group(1))
    own_env = {k: v for k, v in env.items() if not assigns(k, text)}
    deferred = []  # code run through sh -c, eval or $VAR: read once this text's writes are noted (order unknown)

    def inner(code, inner_env, label, at):
        deferred.append((code, inner_env, label, at))

    for code in evaluated:
        if "${{" in code or "`" in code or "$(" in code or re.search(r"(?:^|[\s;&|(])\"?\$\{?(?:[A-Za-z_]|[0-9@*])", code):
            findings.append(f"{where}: evaluates {code.strip()!r}, which the check cannot read")
            continue
        # read from the step's directory; after a cd the check cannot tell where it runs
        inner(code, own_env, f"{where} (sh -c)", None if CD.search(text) else cwd)
    for code in single:
        # a command word this text set (export X=/tmp/t; bash -c '"$X"'): the inner shell runs what the check cannot read
        outer = [n for n in re.findall(CMD_START + r"\"?\$\{?([A-Za-z_]\w*)", code) if assigns(n, text) and not assigns(n, code)]
        if "${{" in code or outer or re.search(CMD_START + r"(?:exec\s+)?\"?\$\{?[0-9@*]", code):  # bash -c '"$@"' _ ./x
            findings.append(f"{where}: evaluates {code.strip()!r}, which the check cannot read")
            continue
        inner(code, own_env, f"{where} (sh -c)", None if CD.search(text) else cwd)

    def cut(m):
        for problem in code_problems("node" if m.group(1) in ("tsx", "ts-node") else m.group(1), m.group(3)):
            findings.append(f"{where}: {problem}")
        return m.group(0).split("\n", 1)[0] + "\n" + m.group(2)

    text = HEREDOC.sub(cut, text)
    # Here-doc bodies are data, except one fed to a shell (bash <<EOF), for the command-position checks.
    # A multi-line array (FILES=( … )) holds words, not commands.
    text_arrays = re.sub(r"^(\s*[A-Za-z_]\w*\+?=\()[^()]*\n[^()]*\)", r"\1)", text, flags=re.M)
    shell_word = r"(?:(?:/\S*/)?(?:sudo|env|exec|nice|command)(?:\s+-\S+|\s+\w+=\S*)*\s+)*(?:/\S*/)?(?:bash|sh|zsh|dash|ksh|ash|source|\.)"
    to_shell = r"(?:^|[\s;&|(])" + shell_word + r"\s*(?:-\S+\s*)*"
    def body(m):
        piped = re.search(
            r"\|\s*(?:(?:sudo|env|exec|nice|xargs|command)(?:\s+-\S+)*\s+)*(?:/\S*/)?(nodejs|node|tsx|ts-node|python3?|perl|ruby|php|bun|deno)\b",
            m.group(3),
        )
        if piped:  # cat <<EOF | node: the body is code
            lang = "python" if piped.group(1).startswith("python") else "node"
            if lang == "python" or piped.group(1) in ("node", "nodejs", "tsx", "ts-node"):
                findings.extend(f"{where}: {p}" for p in code_problems(lang, m.group(4)))
            else:
                findings.append(f"{where}: pipes a here-doc to {piped.group(1)}, which the check does not model")
        if re.search(to_shell + "$", m.group(1)) or re.search(r"\|\s*" + shell_word + r"(?:\s|$)", m.group(3)):
            return m.group(0)
        return m.group(1) + " " + m.group(3)

    commands = HEREDOC_ANY.sub(body, text_arrays)
    for line in clean(commands):
        if EXPR_CMD.search(line):
            findings.append(f"{where}: runs an expression the check cannot read ({line.strip()!r})")
    def run_var(name, word, quoted):
        value = None if assigns(name, text) else env.get(name)  # the text's own value wins over env:
        shown = re.sub(WORKSPACE, "", str(value)) if isinstance(value, Written) else str(value)
        if value is not None and "${{" not in str(value) and "$" not in shown:
            inner(str(value), env, f"{where} (${name})", None if CD.search(text) else cwd)
        else:
            # set by nothing the check reads (env:, a parsed $GITHUB_ENV write), or set to something it cannot read
            findings.append(f"{where}: runs {word.strip()!r}, a command the check cannot read")

    def keep_var(m):  # quoted text masked, but a quoted "$VAR" stays as it is
        q = m.group(0)
        return q if q[0] == "\\" or re.fullmatch(r'"(?:' + VAR_WORD + r"|" + EXPANSION + r'|\$\{\w+\[[@*]\]\})"', q) else "_q_"

    run_arrays = set(re.findall(r"\$\{(\w+)\[[@*]\]\}", text))  # arrays expanded somewhere: their words may be a command
    marked = [no_arrays(re.sub(r"(^|\s)#(\s.*)?$", "", QUOTED.sub(keep_var, line)), run_arrays) for line in lines(commands)]
    for line in marked:
        b = re.search(CMD_START + r"[\w./-]*\\[A-Za-z_]", line)
        if b and "=~" not in line[: b.end()]:  # n\px, \npx run npx; [[ $r =~ ^(\S+)$ ]] is a regex
            findings.append(f"{where}: runs a backslash-escaped command word ({line.strip()!r}), which the check does not read")
        if SUBST_CMD.search(line):
            findings.append(f"{where}: runs the output of a command substitution ({line.strip()!r}), which the check cannot read")
        for v in VAR_CMD.finditer(line):
            run_var(v.group(1) or v.group(2), v.group(0), False)
        for a in ARRAY_CMD.finditer(line):
            # "${cmd[@]}" runs the array's first word: readable only when every cmd=( … ) here is one
            # line starting with a literal word (its words then sit in command position after the "(").
            name = a.group(1)
            sets = re.findall(rf"(?:^|[\s;&|(]){name}=(.*)$", text, re.M)
            other = re.search(rf"(?:^|[\s;&|(\"']){name}\[|\b(?:read\b[^;&|\n]*-\w*a\w*\s+|mapfile\b[^;&|\n]*\s|readarray\b[^;&|\n]*\s){name}\b", text, re.M)
            if other or not sets or not all(re.match(r"""\((?!\s*\))(?!\s*["']?\$)[^)\n]*\)""", v) for v in sets):
                findings.append(f"{where}: runs {a.group(0).strip()!r}, an array the check cannot read")
    for line in marked + [x for x in lines(commands) if "${{" in x]:
        for q in QUOTED_CMD.finditer(line):
            before_quote = line[: q.start() + q.group(0).rfind('"', 0, len(q.group(0)) - 1)]
            if timeout_duration(before_quote) or re.search(r"[\w\]]\+?=\(\s*$", before_quote):
                continue  # timeout -k 5 "$limit" cmd: the duration; args=("$A" b): an array element
            if q.group(1) or q.group(2):
                run_var(q.group(1) or q.group(2), q.group(0), True)
            else:
                findings.append(f"{where}: runs {q.group(0).strip()!r}…, which the check cannot read")
    for raw_line in lines(commands):  # quoted text masked: 'bash|zsh' is a word, not a pipe
        line = QUOTED.sub(lambda m: m.group(0) if m.group(0).startswith("\\") else "_q_", raw_line)
        for p in PIPE_SHELL.finditer(line):
            arm = line[p.end():].lstrip().startswith(")") and re.fullmatch(CASE_BEFORE, line[: p.start()] + "|")
            if arm or "=~" in line[: p.start()] or re.search(r"(?<!<)<<(?!<)-?\s*['\"]?\w", line):
                continue  # bash|sh) …;;  [[ $s =~ (bash|zsh) ]]  a here-doc fed to a shell is read above
            findings.append(f"{where}: pipes text into a shell ({raw_line.strip()!r}), which runs what the check cannot read")
        for x in XARGS_SHELL.finditer(raw_line):
            if re.search(r"(?:^|\s)(?:-\w*[Ii]|--replace)", x.group(1)) or "{}" in x.group(2):
                findings.append(f"{where}: pipes text into a shell through xargs ({raw_line.strip()!r}), which runs what the check cannot read")
    for line in clean(commands):
        o = OTHER_INTERP.search(line)
        if o:
            findings.append(f"{where}: runs {o.group(1)}, an interpreter the check does not model")
        if re.search(CMD_START + r"(?:/(?:usr/(?:local/)?)?bin/(?:env\s+)?)?deno\b", line):
            findings.append(f"{where}: runs deno, whose tasks, imports and eval the check does not model")
        if CHDIR.search(line):
            findings.append(f"{where}: runs a command in another directory (env -C, sudo -D, find -execdir), which the check does not follow")
        if re.search(ENV_OPTS + r"(?:-\w*S|--split-string)\b", line):
            findings.append(f"{where}: runs env -S, whose split command the check does not read")
    dir_vars = SCRIPT_DIR_VAR.findall(text) if script_dir else []
    for problem in shell_problems(text, env):
        findings.append(f"{where}: {problem}")
    # Paths in command position, each from the directory that a cd before it (earlier in the text) left.
    # Every event is found on one line whose quoted text is masked to the same length, so positions
    # agree; a cd the check cannot follow (a variable, ~, -, bare cd, popd, a cd inside ( ) or $( ),
    # outside the repo) leaves no directory, so a relative path after it fails.
    targets = []
    here = cwd
    FUNC = r"(?:^|[\s;&|(])(?:function\s+[\w:.-]+|[\w:.-]+\s*\(\s*\))\s*(?:\{|\(|$)"
    func_depth = None  # inside a function body: it runs when called, so every write in the text counts for it
    in_case = re.search(r"(?:^|[\s;&|(])case\s", commands)  # a quoted word before ) is a case pattern only in a case
    depth = 0  # if/while/for/case/{ }/( ) blocks open across lines: a cd inside one may not run, or not last
    start = set(seen)
    # what ran before this text: earlier steps, or for a called file, what its caller did up to the call (not
    # the caller's later lines, which seen already holds)
    before = start if prior is None else set(prior)
    local = []  # ((line, column), mark) for this text, so a write only counts for what runs after it

    def where_to(path, at):
        path = re.sub(r"^(?:\$\{?(?:GITHUB_WORKSPACE|PWD)\}?|\$\{\{\s*github\.workspace\s*\}\})/", "", path.strip("\"'"))
        return path, os.path.normpath(path if os.path.isabs(path) else os.path.join(at if at is not None else root, path))

    def note(mark, key):  # in a loop body a mark counts for every run of the text (the loop comes round again)
        seen.add(mark)
        local.append(((-1, -1) if loop else key, mark))

    def wrote(path, at, key):  # record a written path by where it lands, job-wide (seen is shared by the job's steps)
        path, full = where_to(path, at)
        note(("written", full, path.endswith("/") or os.path.isdir(full)), key)

    def at_key(n, pos):  # a run inside a function body comes after every write in the text
        return (float("inf"), pos) if func_depth is not None else (n, pos)

    for n, raw in enumerate(lines(commands)):
        masked = QUOTED.sub(lambda m: m.group(0) if m.group(0).startswith('"$(') else m.group(0)[0] + "_" * (len(m.group(0)) - 2) + m.group(0)[-1], raw)
        masked = no_arrays(re.sub(r"(^|\s)#\s.*$", lambda m: m.group(1) + " " * (len(m.group(0)) - len(m.group(1))), masked), run_arrays)
        if func_depth is None and re.search(FUNC, masked):
            func_depth = depth
        loop = depth > 0 or re.search(r"(?:^|[;&|(])\s*(?:for|while|until)\b", masked)
        for w in WRITE_TO.finditer(masked):
            wrote(raw[w.start(1):w.end(1)], here, (n, w.start()))
        for c in COPY_TO.finditer(masked):
            wrote(raw[c.start(1):c.end(1)].split()[-1], here, (n, c.start()))
        for c in re.finditer(r"\bgit\s+clone\b((?:\s+[^\s;&|<>]+)+)", masked):
            words = [w for w in raw[c.start(1):c.end(1)].split() if not w.startswith("-")]
            wrote((words[-1] if len(words) > 1 else ".") + "/", here, (n, c.start()))  # into DEST, or a new dir here
        for c in IN_PLACE.finditer(masked):
            note(("in-place",), (n, c.start()))
        for c in re.finditer(r"\bnpm\s+ci\b(?:[^;&|\n]*?\s--prefix(?:=|\s+)(\S+))?", masked):
            prefix = raw[c.start(1):c.end(1)] if c.group(1) else "."
            note(("npm-ci", where_to(prefix, here)[1]), (n, c.start()))
        opened = len(re.findall(r"(?:^|[;&|(]|\b(?:then|do|else)(?![\w./-])|!)\s*(?:if|while|until|for|case|select)\b|\{(?=\s|$)|\($", masked))
        closed = len(re.findall(r"(?:^|[;&|])\s*(?:fi|done|esac)\b|(?:^|[\s;])\}|^\s*\)\s*$", masked))
        for q in QUOTED_PATH.finditer(raw):
            case_arm = in_case and re.match(r"\s*(?:\)|\|(?!\|)[^;&]*\))", raw[q.end():]) and re.fullmatch(CASE_BEFORE, masked[:q.start(1)])
            if case_arm or re.search(r"[\w\]]\+?=\(\s*$", raw[:q.start(1)]):
                continue  # "linux/amd64") …;; or args=("./x" …): not a command
            if masked[q.start(1)] == raw[q.start(1)] and (len(q.group(2)) < 1 or masked[q.start(2)] == "_"):
                if not re.search(r"\$(?!\{?GITHUB_WORKSPACE\b)", q.group(2)):
                    targets.append(("run", q.group(2), here, at_key(n, q.start(2))))
                else:
                    findings.append(f"{where}: runs {q.group(0).strip()!r}, a path the check cannot read")
        for q in ODD_PATH.finditer(masked):
            arm_end = q.group(1).endswith(")") or (q.group(1).endswith("|") and re.match(r"(?!\|)[^;&]*\)", masked[q.end(1):]))
            if in_case and arm_end and re.fullmatch(CASE_BEFORE, masked[:q.start(1)]):
                continue  # a case pattern: "${base%/}"/*)
            findings.append(f"{where}: runs {raw[q.start(1):q.end(1)]!r}, a quoted or escaped path the check does not read")
        events = [(m.start(1), "cd", m) for m in CD.finditer(masked)]
        events += [(m.start(1), "run", m) for m in DIRECT.finditer(masked)]
        events += [(m.start(1), "call", m) for m in CALL.finditer(raw)]
        restore = []  # (column of the ")" that ends a one-line subshell, directory before its cd)
        for pos, kind, m in sorted(events, key=lambda e: e[0]):
            while restore and pos > restore[-1][0]:
                here = restore.pop()[1]
            if kind == "cd":
                opens = masked[:pos].count("(") - masked[:pos].count(")")
                close, level = None, opens
                for j in range(pos, len(masked)):
                    level += {"(": 1, ")": -1}.get(masked[j], 0)
                    if opens > 0 and level < opens:
                        close = j
                        break
                if close is not None:
                    # (cd web && ./x), "$(cd "$(dirname "$0")" && pwd)": the cd holds up to the ")" only
                    restore.append((close, here))
                    operand = raw[m.start(2):m.end(2)].strip("\"'")
                    ok = here is not None and operand and re.fullmatch(r"[\w.][\w./-]*", operand)
                    nxt = os.path.normpath(os.path.join(here, operand)) if ok else None
                    here = nxt if nxt and (nxt == root or nxt.startswith(root + os.sep)) and os.path.isdir(nxt) else None
                    continue
                operand = raw[m.start(2):m.end(2)].strip("\"'")
                inside = depth > 0 or masked[:pos].count("(") > masked[:pos].count(")") or re.search(r"\b(?:if|while|until|for|case|then|do)\b|\{", masked[:pos])
                plain = here is not None and operand and not inside and re.fullmatch(r"[\w.][\w./-]*", operand)
                nxt = os.path.normpath(os.path.join(here, operand)) if plain else None
                here = nxt if nxt and (nxt == root or nxt.startswith(root + os.sep)) and os.path.isdir(nxt) else None
            elif kind == "run":
                after = masked[m.end(1):].lstrip()
                if after.startswith(")") and not masked[:m.start(1)].strip(" |"):
                    continue  # a case pattern (linux/amd64) ...)
                targets.append(("run", m.group(1), here, at_key(n, pos)))
            else:
                runner, opts, target = m.group(1), m.group(2), m.group(3)
                target = target if target.startswith(("'", '"')) else re.split(r"[;&|)`]", target)[0]  # bash x.sh; ...
                if runner.startswith("deno"):
                    findings.append(f"{where}: runs deno run, whose imports (npm:, jsr:, URLs) the check does not model")
                    continue
                if runner in ("tsx", "ts-node"):
                    runner = "node"  # runs a JS/TS file
                inline = r"(^|\s)(-[cep]|--eval|--print)(\s|$)" if runner == "node" else r"(^|\s)-[a-z]*c[a-z]*(\s|$)"
                if target in ("-", "-c", "-e", "-p") or re.search(inline, opts) or target.startswith(("'", "-")) or re.match(r"<<-?(?!<)", target):
                    continue  # inline code, or a here-doc on stdin: read above (node < file resolves nothing: fails)
                if runner.startswith(("node", "python")) and LOADS.search(opts + " " + target):
                    findings.append(f"{where}: runs {runner}{opts} {target}, which loads code the check does not follow")
                    continue
                if runner == "." and target in ("==", "="):
                    continue
                targets.append((runner, target, here, at_key(n, pos)))
                if runner in ("source", ".") and here is not None:
                    # a sourced file runs in this shell: a cd there moves us (one the check cannot read: no directory)
                    src = resolve(root, target, here, script_dir, dir_vars)
                    if src is None or re.search(r"(?:^|[\s;&|(\"'])(?:cd|pushd|popd|eval|source|\.)(?:\s|$)", "\n".join(lines(open(src, errors="replace").read())), re.M):
                        here = None
        while restore:
            here = restore.pop()[1]
        depth = max(0, depth + opened - closed)
        if func_depth is not None and depth <= func_depth:
            func_depth = None
    mine = {mark for _, mark in local}
    cmd_lines = lines(commands)
    inner_writes = set()  # what code run through sh -c, eval or $VAR wrote: counts for every run in the text
    for code, inner_env, label, at in deferred:
        inner_writes |= scan_text(root, code, inner_env, label, at, script_dir, seen, findings)
    for runner, target, at, key in targets:
        bare, full = where_to(target, at)
        # earlier steps and files this text ran before (seen, less this text's own marks), then this text's
        # marks that come before the run (an npm ci on the same line counts: npm ci --prefix t && t/.bin/x)
        marks = (seen - start - mine) | before | inner_writes | {m for k, m in local if k < key or (m[0] == "npm-ci" and k[0] == key[0])}
        hit = [w for w in marks if w[0] == "written" and (w[1] == full or w[2] and full.startswith(w[1] + os.sep))]
        if hit or (("in-place",) in marks and not SYSTEM_BIN.fullmatch(bare)):
            findings.append(f"{where}: runs {target}, which this job may have written or changed")
            continue
        path = resolve(root, target, at, script_dir, dir_vars) if at is not None or not re.match(r"\.{0,2}/|[\w.-]+/", target) else None
        if path is not None and runner == "node" and not path.endswith(NODE_EXT):
            findings.append(f"{where}: runs node {target}, a file type the check does not model")
        elif path is not None and runner.startswith("python") and not path.endswith(".py"):
            findings.append(f"{where}: runs {runner} {target}, a file type the check does not model")
        elif path is None and runner == "run" and not target.endswith(SCRIPT_EXT) and (
            SYSTEM_BIN.fullmatch(target) or INSTALLED_BIN.fullmatch(target) and ("npm-ci", full.split(os.sep + "node_modules" + os.sep)[0]) in marks
        ):
            continue  # /usr/bin/env, tools/node_modules/.bin/wrangler after npm ci --prefix tools: not code from this repo
        elif path is None:
            findings.append(f"{where}: runs {runner} {target}, which the check cannot resolve to a file in this repository")
        else:
            # the called file sees its caller's marks up to the end of the call's line (a later line's sed -i
            # has not run yet). Not for a sourced file (its functions run later) or a call that runs beside
            # later commands (cmd &, a pipeline): those see every mark.
            line = QUOTED.sub("_", cmd_lines[key[0]]) if key[0] != float("inf") else ""
            beside = re.search(r"(?<![|&>])&(?![&>])|(?<!\|)\|(?!\|)", line)
            if runner in ("source", ".") or beside or key[0] == float("inf"):
                prior = None
            else:
                prior = (seen - start - mine) | before | inner_writes | {m for k, m in local if k[0] <= key[0]}
            scan_file(root, path, env, at, seen, findings, runner, prior)
    return mine | inner_writes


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


def scan_file(root, path, env, cwd, seen, findings, runner="bash", prior=None):
    """Read a file as the command that runs it would: bash/sh/source as shell, node and python as
    code, and a file run directly by its #! line (shell when it has none)."""
    rel = os.path.relpath(path, root)
    with open(path, encoding="utf-8", errors="replace") as handle:
        text = handle.read()
    if "\x00" in text or "\ufffd" in text:
        findings.append(f"{rel}: is not a text file, so the check cannot read what it runs")
        return
    first = text.split("\n", 1)[0] if text.startswith("#!") else ""
    interp, args = shebang(first) if first and runner == "run" else ("", [])
    if runner.startswith("python"):
        lang = "python"
    elif runner == "node":
        lang = "node"
    elif runner != "run" or not first or interp in ("sh", "bash", "dash"):
        lang = "shell"
    elif interp in ("node", "tsx", "ts-node"):
        lang = "node"
    elif re.fullmatch(r"python3?(?:\.\d+)?", interp):
        lang = "python"
    else:
        findings.append(f"{rel}: its #! line ({first!r}) names an interpreter the check does not model")
        return
    if interp:
        if lang != "shell" and LOADS.search(" " + " ".join(args)):
            findings.append(f"{rel}: its #! line ({first!r}) loads code the check does not follow")
            return
        if lang == "shell" and args and not plain_shell(" ".join([interp] + args)):
            findings.append(f"{rel}: its #! line ({first!r}) passes shell options the check does not follow")
            return
    # A shell file reads env: (eval "$CMD", $VAR), so each env is read again.
    writes = tuple(sorted(str(m) for m in seen if m and m[0] in ("written", "in-place", "npm-ci")))  # a write since: read again
    seen_by = None if prior is None else tuple(sorted(str(m) for m in prior))  # what its caller had done by then
    key = (path, lang, (cwd, tuple(sorted((str(k), str(v)) for k, v in env.items()))) if lang == "shell" else (), writes, seen_by)
    if key in seen:
        return
    seen.add(key)
    if lang != "shell":
        if NAMES_ENV.search(text):  # code that names $GITHUB_ENV may write it, and the check does not read how
            seen.add(("code-ran",))
        mark(text, seen, root, cwd)
        findings.extend(f"{rel}: {p}" for p in code_problems(lang, text))
    else:
        scan_text(root, text, env, rel, cwd, os.path.dirname(path), seen, findings, prior)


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


# A command piped into a shell (echo "npx x" | bash, printf … | sh -s): the shell runs text the check does not read.
PIPE_SHELL = re.compile(
    r"(?<!\|)\|(?!\|)\s*(?:(?:/\S*/)?(?:" + WRAP + r"|exec|nohup|timeout(?:\s+-\S+)*\s+\S+|xargs" + XARGS_OPTS + r"|\w+=\S*)\s+)*"
    r"(?:/\S*/)?(?:bash|sh|zsh|dash|ksh|ash)(?:\s+-[\w-]*)*(?:\s+-s\b[^;&|)]*|\s+--[^;&|)]*)?\s*(?=$|[;&|)])"
)
# xargs into sh -c with the input put in the code (-I/-i/--replace, {}): read on unmasked lines (no code: PIPE_SHELL).
XARGS_SHELL = re.compile(
    r"\|\s*xargs\b([^;&|]*?)\b(?:bash|sh|zsh|dash|ksh|ash)(?:\s+-\w+)*\s+-\w*c\w*(\s*(?=$|[;&|)])|[^;&|]*)"
)
# echo "NAME=value" >> "$GITHUB_ENV": later steps of the job get NAME.
# The one $GITHUB_ENV write the check reads: a whole line, echo "NAME=value" >> "$GITHUB_ENV", the value with
# no quote, backslash, backtick or $( (so the stored text is what the shell writes).
ENV_WRITE = re.compile(r"""^\s*echo\s+"([A-Za-z_]\w*)=([^"\\`]*)"\s*>>\s*"?\$\{?GITHUB_ENV\}?"?\s*$""")
UNREAD = "$(written more than once, by a called file, or before code that may rewrite it)"


class Written(str):
    """A value read from an echo "NAME=value" >> "$GITHUB_ENV" line: the shell expanded $GITHUB_WORKSPACE in it."""  # a $GITHUB_ENV value the check cannot read
# Names whose value changes what later steps run or load, whatever it holds.
NAMES_ENV = re.compile(r"GITHUB_ENV|exportVariable")
CODE_RUN = re.compile(r"(?:^|[\s;&|(`/])(?:node|nodejs|python[\d.]*|deno|bun|tsx|ts-node|ruby|perl|php)(?=\s|$|[;&|)])", re.M)
ENV_DANGER = re.compile(r"^(?:PATH|BASH_ENV|ENV|LD_\w+|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PERL5OPT|PERL5LIB|RUBYOPT|GIT_\w+)$")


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
            for problem in code_problems("node", script, True):
                findings.append(f"{swhere}: {problem}")
            if LOCAL_LOAD.search(script):
                findings.append(f"{swhere}: github-script loads local code, which the check does not follow")
        if step.get("shell") and not re.match(r"^(?:bash|sh)(?:\s|$)", str(step["shell"])):
            findings.append(f"{swhere}: shell {step['shell']!r} is not bash or sh, so the check cannot read its run:")
        if step.get("run") is not None and not isinstance(step["run"], (str, int, float)):
            findings.append(f"{swhere}: run is a {type(step['run']).__name__}, not a string, so the check cannot read it")
        for key in ("run", "shell"):
            if step.get(key) and not (key == "shell" and plain_shell(step[key])):
                scan_text(root, str(step[key]), senv, f"{swhere} ({key})", scwd, None, seen, findings)
        # node/python code run here that names $GITHUB_ENV (its writes are not read, .github#271) may rewrite
        # any name, so a value an earlier step wrote is no longer the one later steps get. A SHA-pinned
        # action is reviewed code that already holds the token, so it does not count.
        run_lines = lines(str(step.get("run") or ""))
        # inline code (python3 -c "…", node <<EOF) can name $GITHUB_ENV on another line: look at the whole step
        names_env = any(NAMES_ENV.search(line) and not ENV_WRITE.match(line) for line in run_lines)
        writes_code = names_env and [line for line in run_lines if CODE_RUN.search(line)]
        if ("code-ran",) in seen or writes_code:
            for name in written:
                written[name] = UNREAD
        if not env_redirected(senv):
            # trusted only when the job writes the name once: a second write (another step, the other
            # branch of an if, a called file) leaves a value the check cannot pick, so "$N" fails
            for i, line in enumerate(run_lines):  # in order
                m = ENV_WRITE.match(line)
                if not m:
                    continue
                first = m.group(1) not in written and m.group(1) not in env  # job env: N stays if the write is skipped
                later_code = ("code-ran",) in seen or (names_env and any(CODE_RUN.search(after) for after in run_lines[i + 1:]))
                written[m.group(1)] = Written(m.group(2)) if first and not later_code else UNREAD
        seen.discard(("code-ran",))
        for mark_ in [m for m in seen if m and m[0] == "env-write"]:
            written[mark_[1]] = UNREAD
        given = step.get("with") if isinstance(step.get("with"), dict) else {}
        if re.search(r"\b(?:exportVariable|addPath)\s*\(", str(given.get("script") or "")):
            findings.append(f"{swhere}: github-script sets env or PATH for later steps (core.exportVariable/addPath), which the check cannot read")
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
        print("An id-token job may run only allowlisted package-manager commands, digest-pinned "
              "containers with no environment, and scripts this check can follow (.github#209).")
        return 1
    print(f"OK no id-token job runs code fetched at run time ({len(paths)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
