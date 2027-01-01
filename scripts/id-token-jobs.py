#!/usr/bin/env python3
"""Fail if a job that may mint an OIDC token runs anything but allowlisted commands.

.github#209, .github#276. A job holds id-token: write when its own permissions grant it, when it sets
none and the workflow's do, or when it sets none in a reusable workflow that sets none (it inherits the
caller's). For each such job this reads every step's run: (and the in-repo scripts, sourced files, node
and python files and local composite actions it runs) with a strict bash reader, and fails closed:

1. Reading. Shell the reader cannot read exactly fails: a backtick, an unclosed quote, time,
   coproc, select, a function body that is not { … }. $( ), <( ), >( ), $(( )) and here-doc text that
   expands are read as commands too.
2. Command words. Every command must be a literal word: a builtin or tool on the allowlist below, a
   function the same text (or a file it sources) defines, or a path to a file in this repository. A
   variable, $( ), glob or partly expanded word in command position fails; so does "$@" outside a
   function or script (a function or script that runs its arguments has each call's arguments read as a
   command). Paths may start with $GITHUB_WORKSPACE/, ${{ github.workspace }}/, .github-workflows-src/
   or the script's own directory ($(dirname "$0")/, SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"), and in
   a local action's step a script may be called as $GITHUB_ACTION_PATH/../../scripts/NAME.
3. The allowlist. Builtins that run nothing (echo, printf, test, read, set, export, local, …) and tools
   that only read or write data, each with the options TOOL_OPTS lists for it (any other option fails,
   so sort --compress-program, tar --to-command or cp -tDIR cannot pass); a non-literal word passed to a
   tool with such options fails unless it follows -- or is known not to start with -. let, declare -i,
   $[ ], ${x@P}, ${!x} (but ${!a[@]}), and names in (( )), $(( )), [[ -eq ]], ${a[i]}, ${s:i:n} or
   a[i]=… that the check cannot show hold a number fail (bash runs a[$(cmd)] in such a value;
   ARITH_REVIEWED lists files checked by hand); so does a name the check cannot read given to read,
   mapfile, getopts, printf -v, unset, test -v or [[ -v ]]. Rules for the rest: eval, exec CMD, command CMD (command -v passes), xargs, env CMD, sudo, timeout, nohup and
   any interpreter but bash, node and python3 fail (sh is dash, which reads shell differently: it fails).
   bash runs a repo file (or a quoted here-doc) with only -e/-u/-x/-o options. node runs only a file in
   NODE_REVIEWED, read by hand and pinned by sha256; python3 runs with -I a .py file (or a quoted here-doc
   on `-`, or -c) whose syntax tree uses only the modules, attributes and builtins in PY_MODULES,
   PY_RESTRICTED and PY_BUILTINS. Beyond that their code may not start a package manager, shell or path, import a
   local file that is not here, or name $GITHUB_ENV/$GITHUB_PATH (scripts/app-config-apply.mjs is
   reviewed); start no process and change no environment variable at all (child_process, subprocess,
   os.system/spawn/exec, process.env/os.environ writes) unless the file is in CODE_EXEC_REVIEWED, read by
   hand; nor
   run a string through a shell (exec, execSync, os.system, getoutput), load a module
   named at run time or change where modules load from (sys.path, module.paths). Code that writes files
   counts as a write to the whole workspace unless CODE_WRITE_REVIEWED says where it writes (a here-doc
   whose writes name only sys.argv[N]/process.argv[N] is placed by those argument words). trap takes
   a literal string, read as commands. sed scripts with e/w/r commands, awk programs with system(),
   getline or pipes, find -exec, git settings outside GIT_SAFE_KEY (by -c, GIT_CONFIG_KEY_n or git
   config), git --upload-pack/--receive-pack/--exec/--template/--output/--ext-diff/--textconv/clone -u,
   grep -O and rebase -x, git -C on a folder that is not
   a plain relative path in the workspace or cloned by the same text, gh extension/alias, az extension
   add and az config set, curl --config and -w %output{} fail. openssl runs only dgst and base64. npm runs only:
     npm ci --ignore-scripts [--no-audit] [--no-fund] [--prefix DIR]
     npm --version | npm config get KEY | npm view ARGS...
     npm pack|publish ARGS... with an exact --ignore-scripts token
   and docker only reads or stops containers, or runs one pinned by @sha256:<64 hex> with no
   ACTIONS_ID_TOKEN or docker.sock and only -d, --rm, --init, -i, -t, --read-only, --name, -p, --pull,
   -w, --network (not host, container: or a variable) and -v SRC:DST:ro where SRC is ${RUNNER_TEMP}/path
   or a named volume. A $RUNNER_TEMP mount fails when the job makes a symlink (ln -s, cp -a/-r of a path
   that is not a literal repo path without links, mv, tar x, os.symlink, fs.symlink*), or reads the OIDC
   request token or the whole environment (env, set, declare -p, process.env, os.environ, ${!name},
   /proc/*/environ, getIDToken). A
   <dir>/node_modules/.bin/<name> runs only after npm ci --ignore-scripts --prefix <dir> in the job, with
   <dir>/package-lock.json committed.
4. Writes, with no ordering. A write (>, >>, tee, cp/mv/install/ln, sed -i, curl -o/-O, wget, tar x,
   unzip, git checkout/reset/pull/… or clone, gh … download, az … download; download-artifact, cache, an
   unknown remote action, and a checkout of another repository or ref) lands outside (the runner's temp
   dir, /tmp, $GITHUB_OUTPUT,
   $GITHUB_STEP_SUMMARY, a variable set only to one of those or to $(mktemp …)), or in the workspace.
   Any repo file the job runs or reads as code fails when any step of the job may write it, its
   directory, or the whole workspace (a write the check cannot place counts as the whole workspace).
   A SHA-pinned remote action not on ACTIONS_NO_WORKSPACE_WRITE (and not download-artifact, cache, or
   checkout, which name their path) counts as a write of the whole workspace (.github#416). When
   AZURE_CONFIG_DIR names $RUNNER_TEMP/NAME, a write whose literal target is under that folder fails.
   Paths are compared after symlinks are resolved; a node file also reads node_modules and package.json
   in every folder above it.
   Writes into .git, PATH directories, ~/.local/bin, shell rc files, ~/.gitconfig, ~/.npmrc or any other
   absolute path fail, and so does a relative path that leaves the workspace (../../.. is HOME). git, gh
   and actions/checkout read .git/config in their folder and every folder above it, so a write there, to
   its folder or to the whole workspace fails; a folder write into the runner's temp dir (tar x -C, cp -r,
   mv, gh … download -D) fails with git -C on a clone there. Python writes are read from the syntax tree:
   a literal path or an argument of the run is placed like a shell write; any other path fails.
5. Environment. $GITHUB_ENV is read only as echo "NAME=value" >> "$GITHUB_ENV" with a value that does
   not expand (but for $GITHUB_WORKSPACE and $RUNNER_TEMP); any other write, and any write to
   $GITHUB_PATH, fails. Names that change what commands load or run (PATH, BASH_ENV, LD_*, NODE_OPTIONS,
   PYTHON*, GIT_CONFIG*, most npm_config_*, HOME, XDG_*, TMPDIR, GH_CONFIG_DIR, OPENSSL_*, CURL_HOME, …)
   fail in env:, in $GITHUB_ENV, in export and in NAME=value; so does an env: key that is not a plain
   name (BASH_FUNC_name%%). An upper-case name must also be outside every allowed tool's namespace
   (TOOL_ENV: TAR_OPTIONS, NPM_CONFIG_*, AZURE_<SECTION>_*, LESSOPEN, *_OPTIONS, …) unless ENV_REVIEWED
   lists it. Python reads the environment only as os.environ['NAME'], os.environ.get('NAME') or
   os.getenv('NAME') with a literal NAME.
6. Steps. A remote action, and a reusable workflow a job calls with uses:, must be pinned to a 40-hex
   commit SHA (a reusable workflow of singleton-sd/.github, or one of its actions in OWN_ACTIONS_AT_TAG,
   may use its major tag, @v1: this check runs on it there); a container action (docker://) or a
   local action that is not composite fails; a job container needs a digest; shell: and defaults.run.shell
   must be plain bash; github-script (inline node) fails.

It guards against mistakes, not against someone who can edit this check. When it refuses something
safe, move the logic into a repo script in an allowed shape, or extend the allowlist in review.

Usage: id-token-jobs.py <repo root> <workflow file>...  Exit 1 on a finding.
"""
import hashlib
import os
import re
import shlex
import sys
import types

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


# shell options that change nothing the check reads (set -o NAME, bash -o NAME); keyword (-k) puts every
# NAME=value word into the command's environment, so it is not here
SAFE_SHOPT = {"pipefail", "errexit", "nounset", "xtrace", "verbose", "noglob", "noclobber", "errtrace", "functrace",
              "allexport", "noexec"}  # not posix: it keeps an assignment before a special builtin (IFS=/ :)
SAFE_SHOPT_S = {"nullglob", "failglob", "globstar", "dotglob", "extglob", "nocaseglob", "nocasematch",
                "inherit_errexit", "globasciiranges", "lastpipe"}


def set_opts_problem(words):
    """set/bash options: only literal flags without k, and -o/+o NAME from SAFE_SHOPT, before -- or a name."""
    k = 0
    while k < len(words):
        w = words[k]
        if w == "--":
            return None
        if w is None:
            return "an option the check cannot read"
        if not re.fullmatch(r"[-+][A-Za-z]+", w):
            return None  # positional parameters
        if "k" in w[1:]:
            return f"{w} (keyword mode: every NAME=value word goes into the environment)"
        if w[-1] == "o":
            if k + 1 >= len(words) or words[k + 1] not in SAFE_SHOPT:
                return f"{w} {words[k + 1] if k + 1 < len(words) and words[k + 1] else ''}".rstrip()
            k += 2
            continue
        k += 1
    return None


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
        elif re.fullmatch(r"-[a-zA-Z]+", w) and not re.search(r"[lik]", w):
            # -l and -i source profile or rc files, which the check does not read; -k is keyword mode
            # -o NAME (also -eo NAME): the next word names an option, one of SAFE_SHOPT
            if w.endswith("o"):
                if i + 1 >= len(words) or words[i + 1] not in SAFE_SHOPT:
                    return False
                i += 2
            else:
                i += 1
        elif w in ("--noprofile", "--norc"):
            i += 1
        else:
            return False  # --rcfile FILE and the like load code: read it as before
    return True


def grants(perms):
    return perms == "write-all" or (isinstance(perms, dict) and perms.get("id-token") == "write")


# programs node/python code may start (by a literal name, with an argument list): none of them runs code
# from its arguments. git and gh options that do are refused below; npm only for view and config.
CODE_SPAWN_OK = {"git", "gh", "tar", "az"}
CP_FUNCS = r"(?:execSync|execFileSync|execFile|spawnSync|spawn|fork|exec)"
PY_FUNCS = r"(?:system|popen|getoutput|getstatusoutput|run|call|check_call|check_output|Popen|spawn\w*|exec[lv]\w*)"


# .github#418 round 2: python code is read as a syntax tree against an allowlist, not searched for bad names.
# Only these modules may be imported; for the ones that can start processes or change the interpreter, only the
# listed attributes. No name starting with _ (dunders reach __dict__, __class__, __builtins__), only the listed
# builtins, and a module that has restricted attributes may only be used as module.attribute.
# not operator or string (attrgetter and Formatter read attributes named by a string), nor tarfile, zipfile or
# argparse (they write files the check does not place)
PY_MODULES = {
    "json", "sys", "os", "os.path", "posixpath", "re", "pathlib", "secrets", "hashlib", "hmac", "base64", "binascii",
    "datetime", "time", "typing", "collections", "textwrap", "itertools", "functools", "math", "urllib",
    "urllib.parse", "urllib.request", "urllib.error", "csv", "dataclasses", "enum", "fnmatch", "glob", "io", "shlex",
    "uuid", "unicodedata", "html", "difflib", "stat", "errno", "copy", "heapq", "bisect", "decimal", "fractions",
    "random", "struct", "zlib", "tempfile", "ipaddress", "email.utils", "http", "http.client", "calendar", "pprint",
    "statistics", "contextlib", "abc", "types", "codecs", "platform", "shutil",
}
PY_RESTRICTED = {
    "os": {"path", "environ", "getenv", "sep", "linesep", "pathsep", "listdir", "walk", "scandir", "stat", "lstat",
           "fspath", "getcwd", "makedirs", "mkdir", "remove", "unlink", "rename", "replace", "rmdir", "chmod",
           "devnull", "name", "curdir", "pardir", "extsep", "readlink", "access", "R_OK", "W_OK", "X_OK", "F_OK",
           "symlink", "link", "cpu_count", "fsencode", "fsdecode", "PathLike", "get_terminal_size", "getpid", "isatty"},
    "sys": {"argv", "stdin", "stdout", "stderr", "exit", "version_info", "version", "platform", "maxsize", "byteorder",
            "getdefaultencoding", "getfilesystemencoding", "executable", "exc_info", "float_info", "getsizeof"},
    "shutil": {"copy", "copy2", "copyfile", "copytree", "move", "rmtree", "which", "disk_usage", "get_terminal_size",
               "copymode", "copystat"},
    "platform": {"system", "machine", "python_version", "release"},
    "types": {"SimpleNamespace", "MappingProxyType"},
    "tempfile": {"mkdtemp", "mkstemp", "TemporaryDirectory", "NamedTemporaryFile", "gettempdir", "TemporaryFile"},
    "codecs": {"open", "decode", "encode", "BOM_UTF8"},
    "http": {"HTTPStatus", "client"},
    # io.FileIO writes without open(); uuid.getnode can start ip/ifconfig
    "io": {"StringIO", "BytesIO", "TextIOWrapper", "open", "SEEK_SET", "SEEK_CUR", "SEEK_END",
           "UnsupportedOperation", "IOBase", "TextIOBase", "DEFAULT_BUFFER_SIZE"},
    "uuid": {"uuid4", "uuid5", "uuid3", "UUID", "NAMESPACE_DNS", "NAMESPACE_URL", "NAMESPACE_OID", "NAMESPACE_X500"},
    # get_type_hints evaluates string annotations
    "typing": {"Any", "Optional", "List", "Dict", "Tuple", "Set", "FrozenSet", "Iterable", "Iterator", "Callable",
               "Union", "Sequence", "Mapping", "MutableMapping", "NamedTuple", "TypedDict", "cast", "Literal",
               "Generator", "IO", "TextIO", "BinaryIO", "TYPE_CHECKING", "Type", "TypeVar", "Final", "ClassVar"},
}
PY_ENV_WRITE = {"update", "setdefault", "pop", "popitem", "clear"}
PY_BUILTINS = {
    "print", "len", "str", "int", "float", "bool", "bytes", "bytearray", "list", "dict", "set", "frozenset", "tuple",
    "range", "enumerate", "zip", "map", "filter", "sorted", "reversed", "min", "max", "sum", "any", "all", "abs",
    "round", "isinstance", "repr", "hash", "chr", "ord", "hex", "oct", "bin", "divmod", "pow", "iter", "next", "open",
    "slice", "ascii", "callable", "id", "memoryview", "complex", "object", "property", "staticmethod",
    "classmethod", "super", "issubclass", "input", "True", "False", "None", "NotImplemented", "Ellipsis",
    "SystemExit", "KeyboardInterrupt", "StopIteration", "GeneratorExit",
}
PY_FRAME_ATTRS = {"gi_frame", "gi_code", "f_globals", "f_builtins", "f_locals", "f_back", "f_code", "tb_frame",
                  "tb_next", "co_code", "cr_frame", "ag_frame", "func_globals", "mro"}


def py_module_attr(module, attr):
    """The real stdlib module (attr None) or its attribute, imported in the checker; None if absent."""
    import importlib
    try:
        mod = importlib.import_module(module)
    except Exception:
        return None
    if attr is None:
        return mod
    obj = getattr(mod, attr, None)
    if obj is None and isinstance(mod, types.ModuleType) and hasattr(mod, "__path__") and re.fullmatch(r"[a-z]\w*", attr):
        # a submodule the checker itself has not imported yet (http.client): resolve it the same way every run
        # (.github#418 round 3)
        try:
            obj = importlib.import_module(f"{module}.{attr}")
        except Exception:
            obj = None
    return obj


PY_PATH_WRITE_METHODS = {"write_text", "write_bytes", "touch", "mkdir", "unlink", "rmdir", "chmod", "lchmod",
                         "symlink_to", "hardlink_to", "rename", "link_to"}
PY_OS_WRITE = {"makedirs", "mkdir", "remove", "unlink", "rename", "renames", "replace", "rmdir", "removedirs", "chmod",
               "symlink", "link", "truncate", "utime", "mkfifo", "mknod", "chown", "lchown"}
PY_SHUTIL_WRITE = {"copy", "copy2", "copyfile", "copytree", "move", "rmtree", "copymode", "copystat"}


def py_ast_problems(code, writes=None):
    """Why python code is outside the allowlist (empty if inside). writes, if a list, gets each file the code may
    write: ("lit", path), ("argv", n) for sys.argv[n], ("runner", NAME) for $GITHUB_OUTPUT/$GITHUB_STEP_SUMMARY, or
    ("unknown", text)."""
    import ast
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError, RecursionError) as e:
        return [f"python code the check cannot parse ({type(e).__name__})"]
    out, aliases, bound, imported = [], {}, set(), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name not in PY_MODULES:
                    out.append(f"python code imports {a.name}, which is not on the id-token allowlist")
                if a.asname:
                    mod = py_module_attr(a.name, None)
                    aliases[a.asname] = mod.__name__ if isinstance(mod, types.ModuleType) else a.name
                else:
                    aliases[a.name.split(".")[0]] = a.name.split(".")[0]
        elif isinstance(node, ast.ImportFrom):
            if node.level or node.module not in PY_MODULES:
                out.append(f"python code imports from {'.' * node.level}{node.module or ''}, which is not on the id-token allowlist")
                continue
            for a in node.names:
                if node.module in ("os", "shutil", "io", "codecs") and a.name in PY_OS_WRITE | PY_SHUTIL_WRITE | {"open"}:
                    out.append(f"python code imports {a.name} from {node.module} by name; call {node.module}.{a.name}")
                    continue
                if node.module == "os" and a.name in ("environ", "environb", "getenv", "getenvb"):
                    out.append(f"python code imports {a.name} from os by name; read os.environ['NAME'] or os.getenv('NAME')")
                    continue
                obj = py_module_attr(node.module, a.name) if a.name != "*" else None
                if a.name == "*" or a.name.startswith("_") or (node.module in PY_RESTRICTED and a.name not in PY_RESTRICTED[node.module]):
                    out.append(f"python code imports {a.name} from {node.module}, which is not on the id-token allowlist")
                elif isinstance(obj, types.ModuleType):
                    if obj.__name__ not in PY_MODULES:
                        out.append(f"python code imports the module {obj.__name__} through {node.module}")
                    aliases[a.asname or a.name] = obj.__name__
                else:
                    imported.add(a.asname or a.name)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(node.name)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bound.add(node.id)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            bound.add(node.name)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            out.append("python code uses global/nonlocal")
        elif isinstance(node, ast.MatchAs) if hasattr(ast, "MatchAs") else False:
            if node.name:
                bound.add(node.name)
    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node

    def mod_of(node):
        """The module a Name or Attribute chain evaluates to (resolved against the real module, so glob.os is
        os and os.path is posixpath), or None."""
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            return aliases.get(node.id)
        if isinstance(node, ast.Attribute):
            base = mod_of(node.value)
            if base is None:
                return None
            obj = py_module_attr(base, node.attr)
            return obj.__name__ if isinstance(obj, types.ModuleType) else None
        return None
    for name in aliases:
        if name in bound:
            out.append(f"python code binds {name}, the name of a module it imports, to something else")
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            if node.attr.startswith("_") or node.attr in PY_FRAME_ATTRS:
                out.append(f"python code reads the attribute {node.attr}")
            if node.attr in ("format", "format_map"):
                out.append("python code uses str.format, which reads attributes named in the string; use an f-string")
            base = mod_of(node.value)
            if base is not None:
                if base in PY_RESTRICTED and node.attr not in PY_RESTRICTED[base]:
                    out.append(f"python code uses {base}.{node.attr}, which is not on the id-token allowlist")
                sub = mod_of(node)
                if sub is not None and sub not in PY_MODULES:
                    out.append(f"python code reaches the module {sub} through {base}.{node.attr}")
            # os.environ changed: os.environ[...] = …, os.environ.update(…), del os.environ[...]
            if isinstance(node.value, ast.Attribute) and node.value.attr == "environ" and node.attr in PY_ENV_WRITE:
                out.append("python code changes os.environ, which later processes inherit")
        elif isinstance(node, ast.Subscript) and isinstance(node.ctx, (ast.Store, ast.Del)) and \
                isinstance(node.value, ast.Attribute) and node.value.attr == "environ":
            out.append("python code changes os.environ, which later processes inherit")
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            if node.id.startswith("_"):
                out.append(f"python code reads the name {node.id}")
            elif node.id not in bound and node.id not in aliases and node.id not in imported and node.id not in PY_BUILTINS and \
                    not re.fullmatch(r"\w*(?:Error|Exception|Warning)", node.id):
                out.append(f"python code uses {node.id}, which is not a builtin on the id-token allowlist")
        # a module used as a value (m = glob.os; f(os)): only module.attribute is read
        if isinstance(node, (ast.Name, ast.Attribute)) and isinstance(getattr(node, "ctx", None), ast.Load):
            m = mod_of(node)
            parent = parents.get(node)
            if m is not None and not (isinstance(parent, ast.Attribute) and parent.value is node):
                out.append(f"python code uses the module {m} as a value, not as module.attribute")
    if writes is None:
        writes = []

    def const_str(n):
        if isinstance(n, getattr(ast, "Index", ())):
            n = n.value
        return n.value if isinstance(n, ast.Constant) and isinstance(n.value, str) else None

    def env_name(n):
        """NAME for os.environ['NAME'], os.environ.get('NAME') or os.getenv('NAME'), else None."""
        if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Attribute) and n.value.attr == "environ" and mod_of(n.value.value) == "os":
            return const_str(n.slice)
        if isinstance(n, ast.Call) and n.args and isinstance(n.func, ast.Attribute):
            f = n.func
            if f.attr == "getenv" and mod_of(f.value) == "os" or \
                    f.attr == "get" and isinstance(f.value, ast.Attribute) and f.value.attr == "environ" and mod_of(f.value.value) == "os":
                return const_str(n.args[0])
        return None

    def target(n):
        v = const_str(n)
        if v is not None:
            return ("lit", v)
        if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Attribute) and n.value.attr == "argv" and \
                mod_of(n.value.value) == "sys":
            sl = n.slice.value if isinstance(n.slice, getattr(ast, "Index", ())) else n.slice
            if isinstance(sl, ast.Constant) and isinstance(sl.value, int):
                return ("argv", sl.value)
        name = env_name(n)
        if name in ("GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"):
            return ("runner", name)
        if isinstance(n, ast.Call) and len(n.args) == 1 and not n.keywords and (
                isinstance(n.func, ast.Name) and n.func.id in imported and n.func.id in ("Path", "PurePath", "PosixPath")
                or isinstance(n.func, ast.Attribute) and n.func.attr in ("Path", "PurePath", "PosixPath") and mod_of(n.func.value) == "pathlib"):
            return target(n.args[0])
        return ("unknown", ast.unparse(n)[:60] if hasattr(ast, "unparse") else type(n).__name__)

    def spread(call):
        return any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords)

    def read_only(mode):
        v = const_str(mode) if mode is not None else "r"
        return v is not None and set(v) <= set("rbtU")
    for node in ast.walk(tree):
        parent = parents.get(node)
        called = isinstance(parent, ast.Call) and parent.func is node
        # .github#418 round 3: os.environ only as os.environ['NAME'] or os.environ.get('NAME'[, default]), and
        # os.getenv('NAME'[, default]): a name built at run time (GITHUB_ + ENV) or a scan over the environment fails
        if isinstance(node, ast.Attribute) and node.attr in ("environ", "getenv") and mod_of(node.value) == "os":
            ok = False
            if node.attr == "environ":
                if isinstance(parent, ast.Subscript) and parent.value is node and const_str(parent.slice) is not None:
                    ok = True
                elif isinstance(parent, ast.Attribute) and parent.value is node and parent.attr == "get":
                    call = parents.get(parent)
                    ok = isinstance(call, ast.Call) and call.func is parent and 1 <= len(call.args) <= 2 and \
                        not call.keywords and not spread(call) and const_str(call.args[0]) is not None
            else:
                ok = called and 1 <= len(parent.args) <= 2 and not parent.keywords and not spread(parent) and \
                    const_str(parent.args[0]) is not None
            if not ok:
                out.append("python code reads the environment other than as os.environ['NAME'], os.environ.get('NAME') "
                           "or os.getenv('NAME') with a literal NAME")
        # files the code may write, read from the tree: open() and its kin with a mode that is not a literal of
        # r, b and t only, spread arguments, pathlib, os and shutil writes, and any of them named but not called
        if isinstance(node, ast.Name) and node.id == "open" and isinstance(node.ctx, ast.Load) and \
                node.id not in bound and node.id not in aliases and node.id not in imported:
            if not called:
                writes.append(("unknown", "open used as a value"))
            elif spread(parent) or not read_only(parent.args[1] if len(parent.args) > 1 else
                                                 next((k.value for k in parent.keywords if k.arg == "mode"), None)):
                writes.append(target(parent.args[0]) if parent.args and not spread(parent) else ("unknown", "open(*…)"))
        elif isinstance(node, ast.Attribute):
            base = mod_of(node.value)
            if node.attr == "open" and base in ("io", "codecs"):
                if not called:
                    writes.append(("unknown", f"{base}.open used as a value"))
                elif spread(parent) or not read_only(parent.args[1] if len(parent.args) > 1 else
                                                     next((k.value for k in parent.keywords if k.arg == "mode"), None)):
                    writes.append(target(parent.args[0]) if parent.args and not spread(parent) else ("unknown", f"{base}.open(*…)"))
            elif node.attr == "open" and base is None:
                # Path(…).open(mode): the receiver is the file
                if not called:
                    writes.append(("unknown", "a .open method used as a value"))
                elif spread(parent) or not read_only(parent.args[0] if parent.args else
                                                     next((k.value for k in parent.keywords if k.arg == "mode"), None)):
                    writes.append(target(node.value))
            elif base == "urllib.request" and node.attr == "urlretrieve":
                if not called or spread(parent):
                    writes.append(("unknown", "urllib.request.urlretrieve"))
                else:
                    dest = parent.args[1] if len(parent.args) > 1 else next((k.value for k in parent.keywords if k.arg == "filename"), None)
                    if dest is not None:  # with no filename it writes a temp file
                        writes.append(target(dest))
            elif base == "os" and node.attr in PY_OS_WRITE or base == "shutil" and node.attr in PY_SHUTIL_WRITE:
                if not called or spread(parent):
                    writes.append(("unknown", f"{base}.{node.attr}"))
                else:
                    kw = {k.arg: k.value for k in parent.keywords}
                    pos = list(parent.args)
                    if base == "os":
                        # only the path arguments: os.chmod(p, 0o755), os.makedirs(d, 0o700)
                        two = node.attr in ("rename", "renames", "replace", "symlink", "link")
                        names = ("src", "dst") if two else ("path", "name")
                        args = pos[:2 if two else 1] + [kw[n] for n in names if n in kw]
                    elif node.attr == "rmtree":
                        args = pos[:1] + [kw[n] for n in ("path",) if n in kw]
                    elif node.attr == "move":
                        args = pos[:2] + [kw[n] for n in ("src", "dst") if n in kw]
                    else:
                        args = pos[1:2] + [kw[n] for n in ("dst",) if n in kw]  # the source is only read
                    folder = node.attr in ("copytree", "move", "rename", "renames", "replace")
                    if args:
                        writes.extend((*target(a), folder) for a in args)
                    else:
                        writes.append(("unknown", f"{base}.{node.attr}()"))
            elif base is None and (node.attr in PY_PATH_WRITE_METHODS - {"rename"} or
                                   node.attr in ("rename", "replace") and (not called or len(parent.args) == 1 and not parent.keywords)):
                # str.replace(old, new) takes two arguments, Path.replace(target) and Path.rename(target) one
                if not called or spread(parent):
                    writes.append(("unknown", f".{node.attr}"))
                else:
                    folder = node.attr in ("rename", "replace")
                    writes.append((*target(node.value), folder))
                    if node.attr in ("rename", "replace", "symlink_to", "hardlink_to", "link_to") and parent.args:
                        writes.append((*target(parent.args[0]), folder))
    return sorted(set(out))

def code_problems(lang, code, github_script=False, reviewed_exec=False):
    """python3/node code: processes it starts, code it builds, modules it loads, names it reads."""
    out = []
    # fail closed: a process the code starts runs with arguments and makes writes the check does not read
    # (git checkout, tar -x, gh extension install), and an environment change reaches every later process.
    # Only a file in CODE_EXEC_REVIEWED, read by hand, may do either.
    if not reviewed_exec:
        if lang == "node" and re.search(r"child_process", code):
            out.append("node code uses child_process; a process it starts is not read by the check (move the commands "
                       "to shell, or review the file and add it to CODE_EXEC_REVIEWED)")
        if lang == "node" and re.search(r"\bprocess\.env\s*(?:\.\s*[\w$]+|\[[^\]]*\])\s*(?:[-+*/|&]?=(?!=)|\+\+|--)"
                                        r"|\bprocess\.env\s*=(?!=)|Object\.(?:assign|defineProperty|defineProperties)\s*\(\s*process\.env\b"
                                        r"|\bdelete\s+process\.env\b|Reflect\.\w+\s*\(\s*process\.env\b", code):
            out.append("node code changes process.env, which later processes inherit")
        if lang.startswith("python") and re.search(
                r"subprocess|\bpty\b|\bos\.(?:system|popen|spawn\w*|exec\w*|posix_spawn\w*|fork\w*)\b"
                r"|^\s*from\s+os\s+import\b[^\n]*\b(?:system|popen|spawn\w*|exec\w*|posix_spawn\w*|fork\w*)\b", code, re.M):
            out.append("python code starts processes (subprocess, os.system/spawn/exec); a process it starts is not read "
                       "by the check (move the commands to shell, or review the file and add it to CODE_EXEC_REVIEWED)")
        if lang.startswith("python") and re.search(
                r"\bos\.environ\s*(?:\[[^\]]*\])?\s*(?:[|+]?=(?!=))|\bos\.environ\.(?:update|setdefault|pop|popitem|clear|__setitem__)\b"
                r"|\bos\.(?:putenv|unsetenv)\b|\bdel\s+os\.environ\b", code):
            out.append("python code changes os.environ, which later processes inherit")
    if lang.startswith("python") and re.search(r"(?<![\w.])(?:exec|eval|compile)\b(?!\s*\()|\bbuiltins\b", code):
        out.append("python code refers to exec/eval/compile/builtins without calling them by name")
    for m in JS_EXEC.finditer(code):
        cmd, sub = m.group(1), m.group(2)
        if reviewed_exec:
            break
        if not (cmd in CODE_SPAWN_OK or cmd == "npm" and sub in ("view", "config")):
            out.append(f"{lang} code runs {cmd} {sub or ''}, which is not one of {', '.join(sorted(CODE_SPAWN_OK))}".rstrip())
    if not reviewed_exec and re.search(r"""['"`](?:-c|--config(?:=|['"`])|--upload-pack|--receive-pack|--exec\b|--output\b|--template\b|-O|--open-files-in-pager|--ext-diff|-u)['"`=]""", code) \
            and JS_EXEC.search(code):
        out.append(f"{lang} code passes git a -c/--config/--upload-pack/--exec/--output/-O style option, which can run a program or write a file")
    # a spawn function under another name (renamed import, bracket access, a reference that is not a call)
    if lang == "node" and not reviewed_exec and re.search(r"child_process", code) and (
            re.search(r"\{[^{}]{0,2000}\b" + CP_FUNCS + r"\s*:\s*[\w$]", code)
            or re.search(r"""import\s*\{[^{}]{0,2000}\b""" + CP_FUNCS + r"""\s+as\b""", code)
            or re.search(r"""child_process['"]\s*\)\s*\[""", code)
            or re.search(r"(?<![.\w$'\"`])" + CP_FUNCS + r"\b(?!\s*[(:,}]|\s+as\b)", re.sub(r"\{[^{}]{0,2000}\}\s*(?:=\s*require|from)", "", code))):
        out.append(f"{lang} code refers to a child_process function under another name or without calling it")
    if lang.startswith("python") and (
            re.search(r"^\s*import\s+(?:os|subprocess|pty|shutil|commands)\s+as\b|^\s*from\s+(?:os|subprocess|pty)\s+import\s+(?:\*|[^\n]*\bas\b)", code, re.M)
            or re.search(r"\bgetattr\s*\(\s*(?:os|subprocess|pty|builtins|__builtins__)\b|\b(?:globals|locals|vars)\s*\(\s*\)\s*\[|__builtins__", code)
            or re.search(r"\b(?:os|subprocess)\." + PY_FUNCS + r"\b(?!\s*\()", code)
            or re.search(r"\bposix_spawnp?\b|\bfork(?:pty)?\s*\(|\b(?:ctypes|cffi|_posixsubprocess|multiprocessing|importlib|runpy|imp)\b|__import__", code)):
        out.append(f"{lang} code refers to an os/subprocess function under another name or without calling it")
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
    # strings handed to a shell, or loaders pointed somewhere new
    if lang == "node" and re.search(r"""(?<![.\w])(?:exec|execSync)\s*\(|\bshell\s*:\s*(?!false\b)""", code) and not reviewed_exec:
        out.append(f"{lang} code runs a command through a shell (exec, execSync or shell:); use execFile or spawn with an argument list")
    if lang.startswith("python") and re.search(r"\b(?:getoutput|getstatusoutput|system|popen|spawn\w*|exec[lv]\w*|startfile)\s*\(", code):
        out.append(f"{lang} code runs a command through a shell or os.exec* (getoutput, system, popen, …)")
    if lang == "node" and re.search(r"""\brequire\s*\(\s*(?!['"][^'"`$]*['"]\s*\))|\bcreateRequire\b|\bmodule\.paths\b|\b_initPaths\b|\bModule\._""", code):
        out.append(NAMED_AT_RUN_TIME)
    if lang.startswith("python") and re.search(r"\bsys\.(?:path|meta_path|path_hooks|modules)\b|\bsite\.addsitedir\b|\b__import__\b", code):
        out.append(f"{lang} code changes where modules load from (sys.path, sys.modules, site)")
    if not reviewed_exec:
        # RegExp#exec is a method (.exec); child_process loaded whole (a namespace or default import, or
        # require() kept in a variable) hides its calls, so only named imports are read
        if lang == "node" and re.search(r"""(?:(?<!\.)\bexec|\b(?:execSync|execFile|execFileSync|spawn|spawnSync|fork))\s*\(\s*(?!['"][^'"`$\\]*['"]\s*[,)])""", code):
            out.append(f"{lang} code starts a process with a command that is not one string literal")
        if lang == "node" and re.search(r"""import\s+(?:\*\s+as\s+\w+|\w+)\s*(?:,\s*\{[^{}]{0,2000}\}\s*)?from\s*['"](?:node:)?child_process['"]|require\s*\(\s*['"](?:node:)?child_process['"]\s*\)\s*(?![.\w])""", code) and not re.search(r"""(?:const|let|var)\s*\{[^{}]{0,2000}\}\s*=\s*require\s*\(\s*['"](?:node:)?child_process""", code):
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
# code that writes files: the check does not follow where, so the write counts as one to the whole workspace
# (every repo file run later in the job fails) unless CODE_WRITE_REVIEWED says where it writes
CODE_WRITE = re.compile(
    r"(?m)\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|cpSync|rename"
    r"|renameSync|outputFile|writeJson|move|moveSync)\s*\(|\bfs(?:Promises|\.promises)?\.(?:cp|write|open)\b"
    r"|\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?['\"][^'\"]*[wax+][^'\"]*['\"]|\.write_(?:text|bytes)\s*\(|\.open\s*\(\s*['\"][wax]"
    r"|\bshutil\.\w+\s*\(|\bos\.(?:rename|replace|makedirs|mkdir|link|open)\s*\(|\.extract(?:all)?\s*\(|\bos\.fdopen\s*\("
    # named at all, not only called (import { writeFileSync as w }, Reflect.apply(cpSync, …)), and the
    # fs/promises forms
    r"|\b(?:writeFileSync|appendFileSync|createWriteStream|copyFileSync|cpSync|renameSync|openSync|writeSync|writevSync"
    r"|symlinkSync|linkSync|truncateSync|ftruncateSync|outputFile|outputFileSync|writeJson|writeJsonSync|moveSync)\b"
    r"|\b(?:fs|fsp|promises|fsPromises)\s*\.\s*(?:cp|open|write\w*|rename|link|symlink|copyFile|appendFile|truncate)\b"
    r"|import\s*\{[^{}]{0,2000}\b(?:cp|open|link|rename|symlink|truncate|writeFile|appendFile|copyFile|write)\b[^}]*\}\s*from\s*['\"](?:node:)?fs"
    r"|\bshutil\b|^\s*from\s+os\s+import\b[^\n]*\b(?:rename|replace|link|symlink|open|truncate|makedirs|mkdir|write)\b"
    # os.symlink / Path.symlink_to (also after os.remove), urlretrieve, open() with a mode that is not a
    # literal, open bound to another name, and fs reached by a computed name (fs['write' + 'FileSync'])
    r"|\bos\.symlink\b|\.symlink_to\b|\.hardlink_to\b|\burlretrieve\b"
    # pathlib writes (Path.replace moves a file over another; str.replace is caught only with pathlib in the code)
    r"|\.(?:write_text|write_bytes|touch|rename|mkdir|unlink|rmdir|chmod|lchmod)\s*\("
    r"|(?s:\bpathlib\b.*\.replace\s*\(|\.replace\s*\(.*\bpathlib\b)"
    r"|\bopen\s*\([^,()]*,\s*(?!(?:encoding|errors|newline|buffering|closefd|opener)\s*=)[A-Za-z_][\w.]*\s*[,)]"
    r"|\bmode\s*=\s*[A-Za-z_]|=\s*open\b(?!\s*\()|\b(?:fs|fsp|promises|fsPromises)\s*\[")
# a write to the runner's step summary or output file, named straight from the environment: not a repo file
RUNNER_FILE_WRITE = re.compile(
    r"""\b(?:appendFileSync|appendFile|writeFileSync|writeFile)\s*\(\s*process\.env\.GITHUB_(?:STEP_SUMMARY|OUTPUT)\s*,"""
    r"""|\bopen\s*\(\s*os\.environ\[\s*['"]GITHUB_(?:STEP_SUMMARY|OUTPUT)['"]\s*\]\s*,\s*['"]a['"]""")
# this repo's composite actions that callers may use at a major tag (singleton-sd/.github/actions/X@vN) in an
# id-token job: id-token-jobs.test.sh scans each one in an id-token job, so a tag only moves to one that passes
OWN_ACTIONS_AT_TAG = {"azure-oidc-login", "app-config-read", "release-app-token", "npm-publish"}
# reads of the OIDC request token, or of the whole environment (which holds it)
TOKEN_READ = re.compile(r"ACTIONS_ID_TOKEN_REQUEST_TOKEN|/environ\b|\bgetIDToken\b|\bprocess\.env\b(?!\s*(?:\.\s*\w|\[\s*['\"]))"
                        r"|\bos\.environ\b(?!\s*(?:\[\s*['\"]|\.get\s*\(\s*['\"]))")
# a write whose path is one of the code's own arguments: the argument word is recorded as the write
ARGV_WRITE = re.compile(
    r"""\bopen\s*\(\s*sys\.argv\[(\d+)\]\s*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+][^'"]*['"]"""
    r"""|\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(\s*process\.argv\[(\d+)\]\s*,""")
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
    if c == "[":
        raise Unreadable("$[ ] arithmetic")  # the old form of $(( )): it evaluates names as code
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
    cmdpos, depth, pending = True, 0, []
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
            start = i + 2
            i = _arith_end(s, i + 2, subs)
            toks.append(("arith", subs, s[start:i - 2]))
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

    __slots__ = ("assigns", "words", "redirs", "func", "in_loop", "in_sub", "after_close", "arrays", "wrapper", "in_cond", "sub_path", "loop_words")

    def __init__(self):
        self.assigns, self.words, self.redirs, self.arrays = [], [], [], []
        self.func, self.in_loop, self.in_sub, self.after_close = None, 0, 0, None
        self.wrapper = False
        self.in_cond = False
        self.loop_words = None  # a for loop's setter: the words it loops over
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
        nonlocal cur, cmdpos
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
            cur.arrays.append(Word("((" + tok[2] + "))", None, tok[1], False, False))
            expect = "for-in"
            i += 1
            continue
        if kind == "arith":
            cur.arrays.append(Word("((" + tok[2] + "))", None, tok[1], False, False))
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
            setter = _setter(lit, func_stack, loop_stack, sub_depth)
            setter.loop_words = []
            cmds.append(setter)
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
            setter.loop_words.append(w)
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
DANGER_NAMES = re.compile(
    # the Azure CLI's config folder (extensions, config); the TLS trust and proxy names (a CA the job wrote
    # lets a proxy read the OIDC token)
    # IFS changes how expansions split into words (only IFS=… read is allowed: check_assign); POSIXLY_CORRECT
    # turns on posix mode
    r"^(?:IFS|POSIXLY_CORRECT|AZURE_CONFIG_DIR|SSL_CERT_\w+|NODE_EXTRA_CA_CERTS|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|NODE_TLS_\w+"
    r"|(?:HTTPS?|ALL|NO)_PROXY|(?:https?|all|no)_proxy|"
    r"PATH|BASH_ENV|ENV|BASHOPTS|SHELLOPTS|PS4|PROMPT_COMMAND|CDPATH|GLOBIGNORE|LD_\w+|DYLD_\w+"
    r"|NODE_OPTIONS|NODE_PATH|DISABLE_V8_COMPILE_CACHE|PYTHON\w*|PERL5\w*|PERLLIB|RUBYOPT|RUBYLIB|GCONV_PATH"
    # git reads many GIT_* names (GIT_ALLOW_PROTOCOL, GIT_TRACE=FILE, GIT_SEQUENCE_EDITOR, …): only these pass
    r"|GIT_(?!CONFIG_COUNT$|CONFIG_KEY_\d+$|CONFIG_VALUE_\d+$|TERMINAL_PROMPT$|CEILING_DIRECTORIES$|AUTH_TOKEN$"
    r"|(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$|HTTP_LOW_SPEED_(?:LIMIT|TIME)$|LFS_SKIP_SMUDGE$)\w+|SSH_ASKPASS|EDITOR|VISUAL|PAGER|BROWSER|(?i:npm_config_)(?!(?i:registry|cache|loglevel|audit|fund|provenance|access|tag|dry_run|yes|fetch_retries|fetch_timeout|fetch_retry_\w+)$)\w+"
    r"|HOME|XDG_\w+|TMPDIR|GH_CONFIG_DIR|GH_\w*PAGER|GH_BROWSER|OPENSSL_\w+|CURL_HOME|WGETRC"
    r"|DOCKER_CONFIG|DOCKER_HOST|BASH_FUNC_\S*|BASH_(?:CMDS|ALIASES|ARGV0|COMPAT|LOADABLES_PATH|XTRACEFD)|COREPACK_\w+|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|CLASSPATH|DOTNET_\w+|AZURE_EXTENSION_\w+"
    r"|GITHUB_(?:ENV|PATH|WORKSPACE|OUTPUT|STATE|STEP_SUMMARY|ACTION_PATH)|RUNNER_(?:TEMP|TOOL_CACHE)|ACTIONS_\w+)$"
)
# .github#418 round 3: a name set in an id-token job must be a plain upper-case data name outside every
# allowed tool's namespace. A tool reads its options from names under its own prefix (TAR_OPTIONS, GZIP,
# NPM_CONFIG_*, AZURE_<SECTION>_<KEY>, LESSOPEN) and libc, openssl and bash read a fixed set: those fail unless
# reviewed in ENV_REVIEWED, so a name no tool reads is the only kind that passes.
TOOL_ENV = re.compile(
    # npm reads npm_config_* in any case; az reads AZURE_<SECTION>_<KEY> for its config sections and azure-identity
    # AZURE_AUTHORITY_HOST, AZURE_FEDERATED_TOKEN_FILE and the client credential names
    r"^(?:AZURE_(?:CORE|EXTENSION|LOGGING|DEFAULTS|CLIENTS|CLOUD|CONFIG|CLI|HTTP|AUTHORITY|FEDERATED|CLIENT_SECRET"
    r"|CLIENT_CERTIFICATE|USERNAME|PASSWORD|MSAL|IDENTITY|STORAGE)(?:_\w*)?"
    r"|(?:NPM_CONFIG|NODE|NVM|YARN|PNPM|COREPACK|PYTHON|PIP|UV|GIT|GH|AZ|LD|DYLD|TAR|XZ|ZSTD|BZIP2?|LZ4?|CURL|WGET"
    r"|SSL|OPENSSL|REQUESTS|JQ|GREP|AWK|SED|SORT|FIND|XDG|LC|TERMINFO|MALLOC|GLIBC|BASH|DOCKER|SSH|GPG|GNUPG|KRB5"
    r"|PERL5?|RUBY|JAVA|DOTNET|AWS|GOOGLE|CLOUDSDK|KUBE|HELM|GO|CARGO|RUSTUP|HIST|COMP|ACTIONS|RUNNER)_\w*"
    r"|PYTHON\w*|PERL\w*|LESS\w*|MAN(?:PAGER|PATH|OPT|SECT|WIDTH)|SSLKEYLOG\w*|GNUPGHOME|GZIP|BZIP2?|LANG|LANGUAGE"
    r"|LOCPATH|GCONV_PATH|NLSPATH|TZ|TZDIR|TERM|SHELL|TMP|TEMP|TMPDIR|HOSTALIASES|RES_OPTIONS|LOCALDOMAIN|EDITOR"
    r"|VISUAL|PAGER|BROWSER|INPUTRC|(?:WGET|NET|CURL)RC|SYSTEM_WGETRC|PREFIX|DESTDIR|KUBECONFIG|CLASSPATH|AWKPATH|INFOPATH|CDPATH|PATH|HOME"
    r"|\w*(?:_OPTIONS|_OPTS|_OPT|CONFIG|_CONF|HOME|PAGER|EDITOR|BROWSER|ASKPASS|_PROGRAM|_COMMAND|_CMD|_HOOK|_PROXY"
    r"|_PRELOAD|_LIBRARY|_LIBRARY_PATH|_EXEC_PATH|_PLUGINS?))$")
# names under a tool's prefix that only carry data, each read by hand: what the tool does with it
ENV_REVIEWED = re.compile(
    # git identity, the -c pairs (each value checked by git_setting_ok), prompts and timeouts
    r"^(?:GIT_(?:CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|TERMINAL_PROMPT|CEILING_DIRECTORIES|AUTH_TOKEN"
    r"|(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)|HTTP_LOW_SPEED_(?:LIMIT|TIME)|LFS_SKIP_SMUDGE)"
    # gh's token and the repository it acts on (GH_HOST is not: it moves where the token goes)
    r"|GH_TOKEN|GH_REPO|GH_PROMPT_DISABLED|GH_NO_UPDATE_NOTIFIER"
    # setup-node's registry token (written into the npmrc setup-node made), npm's registry, cache and flags
    r"|NODE_AUTH_TOKEN|(?i:npm_config_(?:registry|cache|loglevel|audit|fund|provenance|access|tag|dry_run|yes"
    r"|fetch_retries|fetch_timeout|fetch_retry_\w+))"
    # azure/login and az's identity names: which tenant, client and subscription to sign in to
    r"|AZURE_(?:CLIENT_ID|TENANT_ID|SUBSCRIPTION_ID)"
    r")$")


class _Danger:
    """DANGER.match(name): a name that changes what later commands load or run, or one in a tool's namespace."""

    @staticmethod
    def match(name):
        name = str(name)
        if DANGER_NAMES.match(name):
            return True
        if ENV_REVIEWED.match(name):
            return False
        if re.search(r"[a-z]", name):
            # tools read upper-case names; the lower-case ones they read are the proxy names and npm's, yarn's and
            # pnpm's config in any case (npm_config_userconfig)
            return bool(re.match(r"(?i)(?:npm_config_|yarn_|pnpm_|.*_proxy$)", name))
        return bool(TOOL_ENV.match(name))


DANGER = _Danger()
# builtins that run nothing else (trap, eval, exec with a command, command, source, mapfile -C are read apart)
BUILTINS = {
    "echo", "printf", "test", "[", "[[", "((", "true", "false", ":", "exit", "return", "break", "continue", "set",
    "shift", "unset", "export", "readonly", "local", "declare", "typeset", "read", "wait", "kill", "shopt",
    "umask", "ulimit", "getopts", "let", "jobs", "disown", "times", "pwd", "type", "cd", "pushd", "popd",
}


def wrapped_words(words):
    """Drop leading `command`/`builtin` so later builtin checks see printf/read/unset (engineering#902)."""
    while words and words[0].lit in ("command", "builtin"):
        i = 1
        if words[0].lit == "command":
            while i < len(words) and words[i].lit in ("-p", "--"):
                i += 1
        elif i < len(words) and words[i].lit == "-n":
            i += 1
        if i >= len(words) or (words[i].lit or "-").startswith("-"):
            return words
        words = words[i:]
    return words


def scalar_name(lit):
    """`NAME` or `NAME[0]` → `NAME`. A quoted subscript still names that variable (engineering#902)."""
    if not lit:
        return ""
    return re.split(r"[\[=]", lit, 1)[0]
# Tools that read and print data, each with the options it may take: (short flags with no value, short options
# that take one, long options). Any other option fails, so an option that runs a program (sort
# --compress-program, tar --to-command) or writes a file the check does not follow cannot pass. Positional
# words are inputs. cp, mv, ln, tee and tar write: their destinations are recorded (see writes_of).
TOOL_OPTS = {
    "cat": ("", "", ()), "head": ("", "nc", ()), "tail": ("", "nc", ()), "wc": ("lcmw", "", ()),
    "sort": ("Vnrubfu", "ktS", ()), "cut": ("s", "dfc", ()), "tr": ("dsc", "", ()),
    "grep": ("qEFxoivncwlsHhPz", "emAB", ("--", "--quiet", "--fixed-strings", "--extended-regexp")),
    "egrep": ("qxoivncwlsHh", "e", ("--",)), "fgrep": ("qxoivncwlsHh", "e", ("--",)),
    "jq": ("rncSejM", "", ("--arg", "--argjson", "--raw-output", "--compact-output", "--exit-status", "--null-input",
                           "--sort-keys", "--join-output", "--slurp", "--tab")),
    "date": ("uR", "d", ("--utc", "--iso-8601", "--iso-8601=seconds", "-Iseconds", "--rfc-3339=seconds")),
    "basename": ("a", "s", ()), "dirname": ("", "", ()), "realpath": ("emsq", "", ("--relative-to",)),
    "readlink": ("fenmq", "", ()), "mktemp": ("dtuq", "p", ()), "ls": ("1alAdR", "", ()), "stat": ("L", "c", ()),
    "touch": ("", "", ()), "mkdir": ("p", "", ()), "rm": ("rfR", "", ("--",)), "rmdir": ("p", "", ()),
    "chmod": ("R", "", ()), "base64": ("d", "w", ("--decode",)), "sha256sum": ("bc", "", ("--check",)),
    "sha1sum": ("bc", "", ()), "sha512sum": ("bc", "", ()), "md5sum": ("bc", "", ()), "cmp": ("s", "", ()),
    "diff": ("uqr", "", ()), "comm": ("123", "", ()), "paste": ("s", "d", ()), "seq": ("w", "s", ()),
    "od": ("v", "ANt", ()), "sleep": ("", "", ()), "id": ("ungr", "", ()), "whoami": ("", "", ()),
    "uname": ("asrm", "", ()), "hostname": ("", "", ()), "nproc": ("", "", ()), "tee": ("a", "", ()),
    "cp": ("aRrfpvLP", "", ("--",)), "mv": ("fv", "", ("--",)), "ln": ("sfvnT", "", ("--",)),
    "tar": ("cxtzjvO", "fC", ("--exclude",)),  # f and C take the next word (tar's own syntax), see writes_of
}
TOOLS = set(TOOL_OPTS) | {"sed", "awk", "find", "curl", "wget", "git", "gh", "az", "docker", "npm", "node", "python3",
                          "bash", "sh", "openssl"}
# tools with options that run programs, write files or read config: a non-literal word passed to one of
# them could expand to such an option, so it must follow -- or be known to start with / (see may_be_option)
OPTION_SENSITIVE = {"sort", "tar", "cp", "mv", "ln", "git", "curl", "wget", "gh", "az", "docker", "find", "sed",
                    "awk", "openssl", "npm", "jq", "tee", "date", "grep"}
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
# git long options that run a program, load hooks or config, or write a file the check does not place. git
# takes any unique prefix of a long option (--temp is --template), so a prefix of one of these fails too
GIT_REFUSED_LONG = ("--upload-pack", "--receive-pack", "--exec", "--template", "--config-env", "--output",
                    "--open-files-in-pager", "--ext-diff", "--textconv", "--separate-git-dir")


def git_refused_long(word):
    opt = (word or "").split("=", 1)[0]
    if not opt.startswith("--") or len(opt) < 3 or word == "--template=":
        return False
    return any(name.startswith(opt) for name in GIT_REFUSED_LONG)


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
# AZURE_CONFIG_DIR may name the job's own folder in the runner's temp dir (app-config-read keeps its session
# there): ${{ runner.temp }}/NAME, or that path only when the action logs in itself
AZ_DIR = re.compile(r"\$\{\{\s*runner\.temp\s*\}\}/[\w.-]+|\$\{?RUNNER_TEMP\}?/[\w.-]+|\"\$\{?RUNNER_TEMP\}?/[\w.-]+\""
                    r"|\$\{\{ inputs\.login == 'true' && format\('\{0\}/[\w.-]+', runner\.temp\) \|\| '' \}\}")
# pnpm/action-setup may set TMPDIR to one of these folders in RUNNER_TEMP
# (.github#474). Any other TMPDIR still fails. The shared folder is first;
# pages-visual-deps.yml keeps the name it already uses (#446).
PNPM_SETUP_TMPDIR = "${{ runner.temp }}/pnpm-setup-tmp"
VISUAL_DEPS_TMPDIR = "${{ runner.temp }}/visual-deps-tmp"
PNPM_TMPDIR_OK = (PNPM_SETUP_TMPDIR, VISUAL_DEPS_TMPDIR)
ENV_NEUTRAL = {("AZURE_EXTENSION_USE_DYNAMIC_INSTALL", "no"), ("YARN_IGNORE_PATH", "1"), ("LC_ALL", "C"), ("LANG", "C"), ("NODE_DISABLE_COMPILE_CACHE", "1"), ("DISABLE_V8_COMPILE_CACHE", "1"), ("GIT_CONFIG_GLOBAL", "/dev/null"), ("GIT_CONFIG_SYSTEM", "/dev/null"), ("GIT_CONFIG_NOSYSTEM", "1"),
               ("GIT_CONFIG_NOSYSTEM", "true"), ("GIT_TEMPLATE_DIR", ""), ("GIT_PAGER", "cat"), ("PAGER", "cat"),
               *(("TMPDIR", folder) for folder in PNPM_TMPDIR_OK)}


# git settings that only change data, names or messages; any other key fails (diff.external, trailer.*.command,
# gpg.*, core.sshCommand, … run programs, and new ones appear in new git versions)
# options that take the next word as their value, per subcommand (git log --format needs =, so log has none)
GIT_VALUE_OPTS_BY_SUB = {
    "clone": {"--branch", "-b", "--depth", "--origin", "-o", "--filter", "--jobs", "-j", "--shallow-since", "--reference"},
    "checkout": {"-b", "-B", "--orphan"}, "switch": {"-c", "-C", "--orphan"},
    "commit": {"-m", "--message"}, "tag": {"-m", "--message", "--format"}, "notes": {"-m", "--message"},
    "fetch": {"--depth", "--jobs", "-j", "--shallow-since", "--filter"}, "pull": {"--depth"},
    "for-each-ref": {"--format"}, "branch": {"--format"},
}
GIT_VALUE_OPTS = set().union(*GIT_VALUE_OPTS_BY_SUB.values())
# git options the check allows, per subcommand, by exact name (.github#418 round 2): git takes any unique
# prefix of a long option and glued short values (-uCMD), and many options run a program or write outside the
# tree (clone -u, checkout-index --prefix, apply --unsafe-paths, read-tree --index-output), so anything not
# listed fails. (flags, value options): a flag ending in "=" takes its value glued on (--format=%s); a value
# option takes the next word or "=value". A cluster of short flags (-fd) passes when each letter is a flag.
_GLOG = ("--oneline --no-merges --merges --first-parent --reverse --name-only --name-status --stat --numstat "
         "--shortstat --decorate --no-decorate --abbrev-commit --topo-order --date-order --ancestry-path -z "
         "--no-walk --simplify-by-decoration --no-patch -s -p --patch --raw --no-color --exit-code --quiet "
         "--no-ext-diff --no-textconv --format= --pretty= --date= --author= --grep= --since= --until= --after= "
         "--before= --max-count= --skip= --abbrev= --diff-filter= --color= --unified= --follow --all --tags "
         "--branches --remotes --not --boundary --left-right --cherry-pick --right-only --left-only --count "
         "--parents --objects --full-history --no-renames -M -C -r --root --no-commit-id --cached --staged "
         "--check --name-only")
GIT_OPTS = {
    "rev-parse": ("--verify --quiet -q --short --short= --abbrev-ref --abbrev-ref= --symbolic-full-name "
                  "--show-toplevel --git-dir --is-inside-work-tree --is-shallow-repository --absolute-git-dir "
                  "--git-common-dir --show-prefix --show-cdup --symbolic --sq-quote --default", "--default"),
    "log": (_GLOG, "-n"), "show": (_GLOG, ""), "shortlog": ("-s -n -e --summary --numbered --email --format=", ""),
    "diff": (_GLOG, ""), "diff-tree": (_GLOG, ""), "diff-index": (_GLOG, ""), "rev-list": (_GLOG, "-n"),
    "cherry": ("-v", ""),
    "status": ("--porcelain --porcelain= --short -s --branch -b -z --ignored --ignored= --untracked-files= "
               "-u -uno -unormal -uall --no-renames", ""),
    "ls-remote": ("--exit-code --heads --tags --refs -q --quiet --symref --sort= -h -t", ""),
    "ls-files": ("--error-unmatch -z --others -o --cached -c --modified -m --deleted -d --exclude-standard "
                 "--full-name -s --stage --directory --ignored -i --exclude= --unmerged --killed -k", ""),
    "ls-tree": ("--name-only -r -d -t -z --full-tree --full-name --long -l --object-only --format=", ""),
    "describe": ("--tags --abbrev= --always --exact-match --match= --exclude= --long --dirty --first-parent "
                 "--candidates= --all", "--match --exclude"),
    "cat-file": ("-t -s -e -p --batch --batch-check", ""),
    "for-each-ref": ("--format= --sort= --count= --points-at= --merged= --contains= --no-merged=", "--format --sort --count --points-at --merged --contains --no-merged"),
    "merge-base": ("--is-ancestor --all --octopus --fork-point --independent", ""),
    "name-rev": ("--name-only --tags --refs= --no-undefined --always", ""),
    "symbolic-ref": ("--short -q --quiet", ""),
    "branch": ("--list -l --show-current -a -r -v -vv --format= --contains= --merged= --no-merged= --sort= "
               "--points-at= -d -D -f -m -M --force --delete --all --remotes", "--format --contains --merged --points-at --sort"),
    "tag": ("-a --annotate -l --list -d --delete -f --force --no-sign --message= --points-at= --sort= "
            "--contains= --merged= --format= --file=", "-m -F --points-at --sort --contains --format"),
    "remote": ("-v --verbose --push --add --delete", ""),
    "fetch": ("--quiet -q --no-tags --tags --prune --prune-tags --force -f --unshallow --filter= "
              "--no-recurse-submodules --recurse-submodules=no --atomic --porcelain --dry-run --update-shallow "
              "--shallow-since= --deepen= --depth= --no-write-fetch-head --refetch --no-auto-gc", "--depth --filter"),
    "push": ("--quiet -q --force -f --force-with-lease --force-with-lease= --atomic --tags --follow-tags --delete "
             "-d --porcelain --no-verify --dry-run -n --set-upstream -u --no-recurse-submodules", ""),
    "init": ("--quiet -q --initial-branch= --bare --template= --object-format=", "-b --initial-branch"),
    "add": ("-A --all -f --force -u --update --intent-to-add -N --dry-run -n --chmod=+x --chmod=-x -v "
            "--ignore-removal --sparse", ""),
    "commit": ("-q --quiet --allow-empty --allow-empty-message --no-verify -n --amend --no-edit --author= --date= "
               "--message= --file= --signoff --no-gpg-sign -a --all --only --cleanup= --trailer= --no-status",
               "-m -F --author --date --cleanup --trailer"),
    "notes": ("-f --force --ref= --message=", "-m --ref"),
    "update-ref": ("-d --no-deref --stdin -z --create-reflog", "-m"),
    "verify-tag": ("-v --raw", ""), "verify-commit": ("-v --raw", ""),
    "show-ref": ("--verify --heads --tags -q --quiet --hash --exists -s -d --dereference --abbrev --hash= --abbrev=", ""),
    "check-ignore": ("-q -v --no-index -z --stdin -n --quiet --verbose", ""),
    "grep": ("-n -l -L -i -w -E -F -G -P -c -q -z -h -H -I --cached --line-number --files-with-matches "
             "--files-without-match --count --fixed-strings --perl-regexp --extended-regexp --name-only --quiet "
             "--untracked --no-index --ignore-case --word-regexp --max-depth=", "-e --max-depth"),
    "version": ("--build-options", ""), "var": ("-l", ""), "count-objects": ("-v -H", ""),
    "rm": ("--cached -r -f -q --quiet --ignore-unmatch --dry-run -n --sparse", ""),
    "check-ref-format": ("--branch --normalize --allow-onelevel --no-allow-onelevel --refspec-pattern", ""),
    "hash-object": ("-w --stdin --stdin-paths --path= --no-filters --literally", "-t"),
    "write-tree": ("--missing-ok", ""), "commit-tree": ("", "-p -m -F"), "mktag": ("--strict --no-strict", ""),
    "stash": ("-u --include-untracked -q --quiet --keep-index -k --index --message= --name-only --stat -p", "-m"),
    "checkout": ("--quiet -q --force -f --detach --no-track --track", "-b -B --orphan"),
    "switch": ("--detach -q --quiet --discard-changes -f --force --no-track", "-c -C --orphan"),
    "reset": ("--hard --soft --mixed --keep --merge -q --quiet", ""),
    "restore": ("--staged -S --worktree -W --source= --quiet -q", "-s --source"),
    "pull": ("--ff-only --rebase --no-rebase --quiet -q --depth= --no-tags --ff --no-ff --no-edit --autostash", "--depth"),
    "merge": ("--ff-only --no-ff --ff --no-edit --quiet -q --abort --squash --allow-unrelated-histories "
              "--no-verify --message=", "-m"),
    "rebase": ("--abort --continue --quiet -q --autostash --no-autosquash --root --committer-date-is-author-date", "--onto"),
    "cherry-pick": ("-x --no-commit -n --abort --continue --allow-empty --ff --keep-redundant-commits --mainline=", "-m --mainline"),
    "revert": ("--no-edit --no-commit -n --abort --continue --mainline=", "-m --mainline"),
    "am": ("--3way -3 --abort --continue --skip --quiet -q --keep-cr --committer-date-is-author-date --signoff -s", ""),
    "apply": ("--check --index --cached --3way -3 --reverse -R --whitespace= --stat --numstat --summary -v --verbose", ""),
    "read-tree": ("-m -u --reset --empty", ""),
    "checkout-index": ("-a --all -f --force -u -q --stdin -z", ""),
    "sparse-checkout": ("--cone --no-cone --sparse-index --no-sparse-index --stdin", ""),
    "mv": ("-f -k -n -v --dry-run --sparse", ""),
    "clean": ("-f -d -x -X -n -q --dry-run --force --quiet --exclude=", "-e --exclude"),
    "clone": ("--single-branch --no-single-branch --quiet -q --no-tags --filter= --bare --mirror --no-checkout -n "
              "--shallow-since= --sparse --template= --depth= --branch= --origin= --config=",
              "--depth --branch -b --filter --origin -o --jobs -j --config -c"),
}
GIT_OPTS = {k: (set(f.split()), set(v.split())) for k, (f, v) in GIT_OPTS.items()}


def git_option_problem(sub, word):
    """None if word (a literal starting with -) is an option GIT_OPTS allows for sub; else why not.
    Returns "value" when the option takes the next word as its value."""
    flags, values = GIT_OPTS.get(sub, (set(), set()))
    if word in flags:
        return None
    if word in values:
        return "value"
    if word.startswith("--template=") and word != "--template=":
        return f"git {sub} {word} (hooks from a template folder)"
    if word.startswith("--") and "=" in word:
        name = word.split("=", 1)[0]
        if name + "=" in flags or name in values or word in flags:
            return None
    if sub in ("log", "rev-list", "shortlog", "show") and re.fullmatch(r"-\d+", word):
        return None
    if re.fullmatch(r"-[A-Za-z0-9]{2,}", word) and all("-" + ch in flags for ch in word[1:]):
        return None  # a cluster of short flags (clean -fd, add -Af)
    return f"git {sub} {word}"
GIT_SAFE_KEY = re.compile(
    r"(?:user\.(?:name|email)|init\.defaultbranch|advice\.\w+|core\.(?:quotepath|autocrlf|safecrlf|filemode)"
    r"|merge\.directoryrenames|(?:commit|tag)\.gpgsign|color\.\w+|pull\.(?:rebase|ff)|push\.(?:default|autosetupremote)"
    r"|gc\.auto|fetch\.prune|safe\.directory|uploadpack\.allowanysha1inwant|http\.https://[\w.-]+/\.extraheader)", re.I)


def git_setting_ok(key, value):
    """A git -c / GIT_CONFIG_KEY_n / git config setting: a key on GIT_SAFE_KEY, or one that runs programs set to
    the value that turns it off. gpgsign only to false."""
    if key is None:
        return False
    if re.fullmatch(r"(?:commit|tag)\.gpgsign", key, re.I):
        return value in ("false", None)
    if GIT_SAFE_KEY.fullmatch(key):
        return True
    return value is not None and (key.lower(), value) in GIT_NEUTRAL


SAFE_FD = re.compile(r"^(?:[0-9]+|-)$")
NAMED_AT_RUN_TIME = "node code loads a module named at run time or changes where modules load from"
CODE_ENV_REVIEWED = {"scripts/app-config-apply.mjs"}
# code that writes files: where each one writes (reviewed). An int is the argument (after the script) whose
# folder it writes into: that word is then recorded as the write. None: only $GITHUB_OUTPUT, $GITHUB_ENV,
# $GITHUB_STEP_SUMMARY, mkdtemp folders, or the version field of package.json files.
# shell whose arithmetic reads names the check cannot type, each checked by hand: npm-backport-tag.sh reads
# v1..l3 from BASH_REMATCH of a digits-only regex; next-release-tag.sh splits a tag that matched
# ^v1\.[0-9]+\.[0-9]+$ (latest_version_tag)
ARITH_REVIEWED = {"scripts/npm-backport-tag.sh", "scripts/next-release-tag.sh"}
CODE_WRITE_REVIEWED = {
    "scripts/app-config-apply.mjs": None,  # $GITHUB_ENV (read apart), $GITHUB_STEP_SUMMARY, $GITHUB_OUTPUT
    "scripts/lib-publish-storybook-latest.mjs": None,  # $GITHUB_OUTPUT
    "scripts/release-version-push.mjs": None,  # $GITHUB_OUTPUT
    "scripts/lib-release.mjs": None,  # $GITHUB_OUTPUT, a mkdtemp folder, package.json "version" (writeVersions)
    "scripts/assets-publish.mjs": {"sync-pages": 1},  # sync-pages SITE …: copies into SITE; $GITHUB_OUTPUT
    "scripts/commands-stopped.mjs": None,  # the file $COMMANDS_STOPPED_RAN names (NODE_RUNS_ARGS places it)
}  # node code that writes $GITHUB_ENV: reviewed (.github#271)
# shell that writes $GITHUB_ENV in another form: reviewed. azure-kv-read.sh writes NAME<<DELIM blocks through
# $TARGET_FILE and refuses the DANGER names itself.
SHELL_ENV_REVIEWED = {"scripts/azure-kv-read.sh"}
# shell that exports a name built at run time: git-auth-include.sh appends GIT_CONFIG_KEY_<n>=include.path for
# its own 0600 file under $RUNNER_TEMP, and pages-publish-production.sh GIT_CONFIG_KEY_<n>=http…extraheader for
# its own token, both after the caller's GIT_CONFIG_COUNT settings (reviewed).
DYNAMIC_EXPORT_REVIEWED = {"scripts/git-auth-include.sh", "scripts/pages-publish-production.sh"}
# node code that starts a process through a wrapper (run(file, args)), each call a literal command: reviewed.
# files read by hand: every process they start, its arguments and what it writes
# node files that may run in an id-token job, read by hand and pinned by sha256 (.github#418 round 2): a change
# to one fails here until someone reads it again and updates its pin. What each starts and writes:
NODE_REVIEWED = {
    # GITHUB_ENV/OUTPUT/STEP_SUMMARY appends of PUBLIC_ settings; no process; imports workflow-command.mjs
    "scripts/app-config-apply.mjs": "c29df2c598f810110b3f8e2837b88adc262616fb582e3bef6c0ee5c188ba388d",
    # git reads (CODE_EXEC_REVIEWED); imports lib-publish-verify.mjs, run-directly.mjs and workflow-command.mjs
    "scripts/assets-publish.mjs": "0b9bd187dfb099b595807e6ce53e390b933df498775a3e47c3d5faec4574ade9",
    # reads tarballs; no process, no write; loads the tar module of the npm on PATH (NPM_TAR_REVIEWED)
    "scripts/lib-publish-verify.mjs": "aeb4d60a4ea461018a989d3149e521329b14ea7797b3f6645774dabbeb3e5885",
    # GitHub API reads (fetch), a GITHUB_OUTPUT append; no process
    "scripts/lib-publish-storybook-latest.mjs": "2ccd50a0c1cfd0dd15d970db7eec68542e6e88cb2e428b134462fa01df994552",
    # git with hooks off, npm view (CODE_EXEC_REVIEWED)
    "scripts/lib-release.mjs": "5d656ef1e4c8aff1c4e9d5d4427092395f85860443f896cfaf2d66dc8beb5452",
    # reads package files; no process, no write
    "scripts/npm-optional-missing.mjs": "4cfde9f440ae03fab812e36060744eb3a6e8aaca1ae4b408516c956b4c640a18",
    # git reads, a fetch from a bundle, tag, push (CODE_EXEC_REVIEWED)
    "scripts/release-version-push.mjs": "7bd0dc1ba3104de2d750f321d35067d4a0202d6c029915651e04d72364ad447b",
    # realpath of argv[1]; no process, no write
    "scripts/run-directly.mjs": "9b79a2efce5cab4086211aae9981f813e3677cd26d5c0b27101634ca835d9ceb",
    # singleton-sd/db-template's: GitHub API reads (fetch), a GITHUB_STEP_SUMMARY append; no process
    "scripts/audit-direct-pushes.mjs": "d4258b40400a29bd4d1a47f6a97b19e30df96862de992de86a03e51dbc5a81a1",
    # runs its arguments (spawnSync(argv[0], argv.slice(1)), no shell) between ::stop-commands:: lines and writes
    # only the file $COMMANDS_STOPPED_RAN names; imports run-directly.mjs and workflow-command.mjs
    "scripts/commands-stopped.mjs": "b5fd33d23f46c38d57a62a4ae661643e91de59496da6c78d48c6da6916e96a4a",
    # string escaping for workflow commands; no process, no write
    "scripts/workflow-command.mjs": "61608c0bf94fb7a8a29063a6c85b3251a9a69019bf71462e316ff616d75e4f65",
}
CODE_EXEC_REVIEWED = {
    "scripts/lib-release.mjs",  # git (reads, add/commit/tag/push of the release), npm view, gh api/release
    "scripts/release-version-push.mjs",  # git with hooks off: reads, fetch from a bundle into refs, tag, push
    "scripts/assets-publish.mjs",  # git log/merge-base (reads)
    "scripts/commands-stopped.mjs",  # its arguments, read as a command (NODE_RUNS_ARGS)
}
# node files that load a module through createRequire, only while their content is the one NODE_REVIEWED pins:
# lib-publish-verify.mjs loads "tar" from the npm on PATH or next to node (.github#464), the one setup-node
# installed in the same job.
NPM_TAR_REVIEWED = {"scripts/lib-publish-verify.mjs"}
# node files that run their arguments as a command (no shell): the check reads the arguments as one, and the
# name of the env variable that names the one file each writes (its value must be in the runner's temp dir)
NODE_RUNS_ARGS = {"scripts/commands-stopped.mjs": "COMMANDS_STOPPED_RAN"}


class Ctx:
    """Per job: findings, files run or read as code [(rel, where)], writes [(mark, where, kind)], symlink and
    mount flags, the npm ci --prefix dirs, and files already read."""

    def __init__(self, root, findings):
        self.in_action = False  # reading a local action's step (scan_steps)
        self.root, self.findings = root, findings
        self.runs, self.writes = [], []
        self.symlink = self.mount = False
        self.token = []  # where a step reads the OIDC request token or dumps the environment
        self.npm_ci = set()
        self.seen = {}
        # .github#416: folder names under $RUNNER_TEMP used as AZURE_CONFIG_DIR, and writes there
        self.azure_dirs = set()
        self.temp_writes = []  # (raw path, where, what)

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
    except RecursionError:
        ctx.fail(where, "has shell nested deeper than the check reads")
        return {}, False
    # the token itself (its URL is not secret), a name read through another (${!name}), or /proc/*/environ
    if re.search(r"ACTIONS_ID_TOKEN_REQUEST_TOKEN|\$\{!|/environ\b", text):
        ctx.token.append(where)
    for name in funcs:
        if name in BUILTINS or name in TOOLS or name in ("read", "mapfile", "readarray", "command", "builtin", "exec"):
            # a function named like a command hides it: IFS=/ read then runs the function with IFS set
            ctx.fail(where, f"defines a function named {name}, which hides the command of that name")
    st = State(ctx, where, cwd, script_dir, env, cmds, funcs, parse, Unreadable)
    st.text = text
    # sourced files first: their functions are commands here
    for c in cmds:
        if c.words and c.words[0].lit in ("source", ".") and len(c.words) > 1:
            path = st.resolve(c.words[1], st.cwd_of(c))
            if path is not None and path.endswith((".sh", ".bash")) or (path is not None and "." not in os.path.basename(path)):
                funcs.update(scan_file(ctx, path, f"{where}", st.cwd_of(c), env, "source")[0])
    st.funcs = {**((outer.funcs if outer else None) or {}), **funcs}
    st.outer = outer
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
            while i < n and (text[i] != "\n" or (len(text[:i]) - len(text[:i].rstrip("\\"))) % 2 == 1):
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
        self.sourced = set()
        self.cwds = [cwd] * len(cmds)  # until the cwd pass below sets them
        self.assigned = {}
        for c in cmds:
            ws = wrapped_words(c.words)
            head = ws[0].lit if ws else None
            words = c.assigns + ([w for w in ws[1:] if head in ("local", "export", "declare", "typeset", "readonly")] if ws else [])
            for w in words:
                m = re.match(r"^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=", w.raw)
                if m:
                    self.assigned.setdefault(m.group(1), []).append(w.raw[m.end():] if w.lit is None or not w.raw.endswith("=") else w.raw[m.end():])
            if head in ("read", "mapfile", "readarray", "getopts"):
                for w in ws[1:]:
                    if w.lit and re.fullmatch(r"[A-Za-z_]\w*", w.lit):
                        self.assigned.setdefault(w.lit, []).append(None)
            if head == "printf" and len(ws) > 2 and ws[1].lit == "-v":
                self.assigned.setdefault(ws[2].lit or "", []).append(None)
            if head == "unset":
                for w in ws[1:]:
                    name = scalar_name(w.lit)
                    if name and not (w.lit or "").startswith("-"):
                        self.assigned.setdefault(name, []).append(None)
            if head == "wait":
                k = 1
                while k < len(ws):
                    if ws[k].lit == "-p" and k + 1 < len(ws):
                        self.assigned.setdefault(scalar_name(ws[k + 1].lit) or "", []).append(None)
                        k += 2
                        continue
                    k += 1
        # names a builtin sets to a value the check does not read: read, mapfile, getopts, printf -v, unset, wait -p
        self.set_by_builtin = set()
        for c in cmds:
            ws = wrapped_words(c.words)
            head = ws[0].lit if ws else None
            if head == "printf" and len(ws) > 2 and ws[1].lit == "-v":
                self.set_by_builtin.add(ws[2].lit)
            elif head in ("read", "mapfile", "readarray", "getopts", "unset"):
                for w in ws[1:]:
                    name = re.match(r"^([A-Za-z_]\w*)", w.lit or "")
                    if w.lit is None or name:
                        self.set_by_builtin.add(name.group(1) if name else None)
            elif head == "wait":
                k = 1
                while k < len(ws):
                    if ws[k].lit == "-p" and k + 1 < len(ws):
                        self.set_by_builtin.add(scalar_name(ws[k + 1].lit) or ws[k + 1].lit)
                        k += 2
                        continue
                    k += 1
            for w in c.assigns + (ws[1:] if head in ("local", "declare", "typeset", "export", "readonly") else []):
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
            ws = wrapped_words(c.words)
            head = ws[0].lit if ws else None
            if head in ("cd", "pushd", "popd"):
                target = ws[1] if len(ws) > 1 else None
                if head == "cd" and target is not None and len(ws) == 2 and not (c.func or c.in_loop or c.in_cond):
                    here = self.dir_of(target, here)
                else:
                    here = None
                if c.in_sub and c.sub_path == stack[-1][0] and len(stack) > 1 and not (c.func or c.in_loop or c.in_cond):
                    pass  # restored when the subshell ends
                elif c.in_sub:
                    stack = [(p, None) for p, _ in stack]  # a cd the check cannot scope: unknown after it too
            elif head in ("source", ".") or (ws and ws[0].raw in RUNS_ARGS):
                path = self.resolve(ws[1], here) if head in ("source", ".") and len(ws) > 1 else None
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
        $GITHUB_WORKSPACE, ${{ github.workspace }}, .github-workflows-src/, the script's own directory or, in
        a local action, $GITHUB_ACTION_PATH/../../scripts/NAME (one name in scripts/, nothing added before it)."""
        path, base = raw, "cwd"
        if len(path) >= 2 and path[0] == path[-1] and path[0] in "\"'":
            path = path[1:-1]
        # Strip one variable prefix only (engineering#902). Joining $GITHUB_WORKSPACE with $R
        # (the action root) is two prefixes: bash concatenates two absolute paths; the check
        # used to keep only scripts/NAME.
        # in a local action's step, and the scripts it runs: the action is actions/<name> in the checkout
        # (scan_steps), so this is scripts/NAME. Anywhere else the variable is not set.
        m = re.fullmatch(r"\$(?:\{GITHUB_ACTION_PATH\}|GITHUB_ACTION_PATH)/\.\./\.\./(scripts/[\w-][\w.-]*)", path)
        if m and self.ctx.in_action:
            return m.group(1), "root"
        stripped = False
        for prefix in ("${GITHUB_WORKSPACE}/", "$GITHUB_WORKSPACE/", "${{ github.workspace }}/"):
            if path.startswith(prefix):
                path, base, stripped = path[len(prefix):], "root", True
                break
        if not stripped:
            for prefix in ('$(dirname "$0")/', '$(dirname "${BASH_SOURCE[0]}")/', '"$(dirname "$0")"/', '"$(dirname "${BASH_SOURCE[0]}")"/'):
                if path.startswith(prefix):
                    path, base, stripped = path[len(prefix):], "script", True
                    break
        if not stripped:
            m = re.match(r'^"?\$\{?([A-Za-z_]\w*)\}?"?/', path)
            if m and self.is_script_dir(m.group(1)):
                path, base, stripped = path[m.end():], "script", True
            elif m and self.is_root_dir(m.group(1)):
                path, base, stripped = path[m.end():], "root", True
        # Literal checkout folder, not a second variable prefix.
        if path.startswith(".github-workflows-src/"):
            path, base = path[len(".github-workflows-src/"):], "root"
        while path.startswith("./"):
            path = path[2:]
        return path, base

    def word_path(self, word):
        """strip_prefix of a word. A $ in its literal text is quoted or escaped: the shell looks for a name with
        a $ in it, so the prefix stays and the callers refuse the path."""
        if word.lit is None:
            return self.strip_prefix(word.raw)
        if "$" in word.lit.replace("${{ github.workspace }}", ""):
            return word.lit, "cwd"
        return self.strip_prefix(word.lit)

    def is_script_dir(self, name):
        vals = self.assigned.get(name) or []
        pat = re.compile(r'^"\$\(cd "\$\(dirname "(?:\$0|\$\{BASH_SOURCE\[0\]\})"\)" && pwd\)"$')
        return bool(vals) and all(v is not None and pat.match(v) for v in vals)

    def is_root_dir(self, name):
        """REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)" in a local action under actions/<name>."""
        vals = self.assigned.get(name) or []
        pat = re.compile(r'^"\$\(cd "\$\{?GITHUB_ACTION_PATH\}?/\.\./\.\." && pwd\)"$')
        return self.ctx.in_action and bool(vals) and all(v is not None and pat.match(v) for v in vals)

    def resolve(self, word, cwd=None, must_exist=True):
        """The absolute path of a repo file a word names, or None."""
        if word.subs and not re.search(r'\$\(dirname "(?:\$0|\$\{BASH_SOURCE\[0\]\})"\)', word.raw):
            return None
        path, base = self.word_path(word)
        if re.search(r"[$`\"'\\*?\[]", path) or path.startswith(("/", "~")) or not path:
            return None
        start = {"root": self.ctx.root, "script": self.script_dir, "cwd": cwd}[base]
        if start is None:
            return None
        # Do not normpath before realpath: `inside/link/../../scripts` collapses to `scripts` as text,
        # while the kernel follows `link` first (engineering#902).
        full = os.path.join(start, path)
        root = os.path.realpath(self.ctx.root)
        collapsed = os.path.normpath(full)
        if not (collapsed + os.sep).startswith(root + os.sep) and collapsed != root:
            return None
        # the real path, so a run and a write through different symlinks still meet
        real = os.path.realpath(full)
        if not (real + os.sep).startswith(root + os.sep) and real != root:
            return None
        if must_exist and not os.path.isfile(real):
            return None
        return real

    def dir_of(self, word, here):
        if word.lit is not None and word.lit in ("-", "~"):
            return None
        path, base = self.word_path(word)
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
            # always the env file: a step's env: GITHUB_ENV may not override the runner's own (file-command
            # variables are set by the runner), so a write is read as one to github.env
            return "env"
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
        if re.match(r"/dev/(?:fd|stdin)\b|/proc/", raw or ""):
            return ("any", None)  # reopens whatever file a redirect bound to that descriptor
        if re.match(r"""["']?[/$~]""", raw or "") and ".." in re.split(r"""[/"']""", raw or ""):
            return "unplaced"  # $RUNNER_TEMP/../.. or /tmp/../home climbs out of the folder it names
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
            if rel == ".." or rel.startswith("../"):
                return "unplaced"  # ../../.. from the workspace is HOME (~/.gitconfig, ~/.local/bin) (.github#418 round 3)
            return ("repo", rel)
        if ".." in re.split(r"""[/"']""", raw or ""):
            return "unplaced"
        if word.subs or "${{" in word.raw or "$" in word.raw.split("/", 1)[0]:
            return "unplaced"  # its value names the file: it could be $GITHUB_ENV, $GITHUB_PATH or a PATH dir
        if cwd is None:
            return "unplaced"  # a relative path after cd to a folder the check does not know (~, /usr/local/bin)
        return ("any", None)

    def record_write(self, word, cwd, what, kind="write", folder=False):
        """folder: the write can create any file under the word (tar x -C, cp -r, mv, gh … download -D), so a git
        repository's .git/config among them."""
        if ".git" in re.split(r"""[/"']""", word.raw or "") or ".git" in (word.lit or "").split("/") or \
                ".git" in re.sub(r"""["'\\]""", "", word.raw or "").split("/"):
            self.fail(f"writes {word.raw} ({what}), into a .git folder git reads config from")
            return
        if word.glob:
            # a glob or {a,b} list: the check does not expand it, so it could name any file
            self.ctx.writes.append((None, f"{self.where} ({what}: {word.raw} expands)", kind))
            return
        cls = self.write_class(word, cwd)
        if cls == "outside" and not folder:
            risk = self.outside_git_risk(word.raw)
            if risk == "git":
                self.fail(f"writes {word.raw} ({what}), into a .git folder git reads config from")
                return
            if risk == "unknown":
                folder = True  # its path past the temp dir expands: it could name a clone's .git/config
        if cls == "outside":
            self.ctx.temp_writes.append((word.raw, self.where, what))
        if cls == "outside" and folder and self.where not in FOLDER_WRITE_REVIEWED:
            # a folder in the runner's temp dir: it could be a clone git -C runs in (.github#418 round 3)
            self.ctx.writes.append(("@outside", f"{self.where} ({what})", kind))
            return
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
            self.check_assign(w, prefix=c.words[0].lit if c.words else None)
        self.check_arith(c)
        ws = wrapped_words(c.words)
        head = ws[0].lit if ws else None
        name_words = []
        if head in ("read", "mapfile", "readarray"):
            name_words = [w for w in ws[1:] if w.lit and not w.lit.startswith("-")]
        elif head == "getopts" and len(ws) > 2:
            name_words = [ws[2]]
        elif head == "printf" and len(ws) > 2 and ws[1].lit == "-v":
            name_words = [ws[2]]
        elif head == "wait":
            name_words = [ws[i + 1] for i, w in enumerate(ws[:-1]) if w.lit == "-p"]
        for w in name_words:
            if w.lit is not None and re.fullmatch(r"[A-Za-z_]\w*", w.lit) and DANGER.match(w.lit):
                self.fail(f"sets {w.lit} with {head}, which changes what commands load or run")
        for op, fd, target, body in c.redirs:
            if op in ("<", "<>") and fd in ("1", "2"):
                self.fail(f"binds descriptor {fd} to {target.raw} for reading; /dev/stdout or /dev/stderr would then write it")
                continue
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

    def arith_texts(self, c):
        """The arithmetic bash evaluates in c: $(( )), (( )), and the operands of [[ -eq ]] and the like. A
        value evaluated there runs a[$(cmd)] subscripts, so every name in it must hold a number."""
        out = []
        for w in c.assigns + c.words + c.arrays + [r[2] for r in c.redirs]:
            if w.raw.startswith("(("):
                out.append(w.raw[2:-2] if w.raw.endswith("))") else w.raw[2:])
            for m in re.finditer(r"\$\(\(", w.raw):
                depth, j = 0, m.end()
                while j < len(w.raw) and not (depth == 0 and w.raw.startswith("))", j)):
                    depth += {"(": 1, ")": -1}.get(w.raw[j], 0)
                    j += 1
                out.append(w.raw[m.end():j])
            # ${name:offset:length}: both are arithmetic
            for m in re.finditer(r"\$\{#?[A-Za-z_]\w*(?:\[[^\]]*\])?:(?![-=?+])([^}]*)\}", w.raw):
                out.append(m.group(1).replace(":", "+"))
            # ${name[subscript]} of an indexed array: the subscript is arithmetic
            for m in re.finditer(r"\$\{#?!?[A-Za-z_]\w*\[([^\]]*)\]", w.raw):
                if m.group(1) not in ("@", "*") and not self.assoc(w.raw[m.start():m.start(1)]):
                    out.append(m.group(1))
        # NAME[subscript]=value of an indexed array
        for w in c.assigns + (c.words[1:] if c.words and c.words[0].lit in ("local", "declare", "typeset", "export", "readonly") else []):
            m = re.match(r"""['"]?([A-Za-z_]\w*)\[([^\]]*)\]\+?=""", w.raw)
            if m and not self.assoc("${" + m.group(1) + "["):
                out.append(m.group(2))
        if c.words and c.words[0].lit == "[[":
            ws = c.arrays
            for k, w in enumerate(ws):
                if w.lit in ("-eq", "-ne", "-lt", "-le", "-gt", "-ge") and 0 < k < len(ws) - 1:
                    out += [ws[k - 1].raw, ws[k + 1].raw]
        return out

    def check_arith(self, c):
        words = wrapped_words(c.words)
        head = words[0].lit if words else None
        # forms that evaluate a value as code: $[ ], ${x@P}, ${!x} (but ${!a[@]} and ${!prefix*}), and a name
        # given to -v/-R (a[$(cmd)] in it runs)
        for w in c.assigns + c.words + c.arrays + [r[2] for r in c.redirs]:
            raw = w.raw
            if w.lit is not None:
                continue  # nothing in it expands
            if re.search(r"\$\{[^}]*@[PAaKk]\}", raw):
                self.fail(f"uses a ${{name@P}}-style transform ({raw}), which can expand code in the value")
                return
            for m in re.finditer(r"\$\{!([^}]*)\}", raw):
                if not re.fullmatch(r"[A-Za-z_]\w*(?:\[[@*]\]|[@*])", m.group(1)):
                    self.fail(f"uses an indirect expansion ${{!{m.group(1)}}}, which evaluates a name read at run time")
                    return
        ws = c.arrays if head == "[[" else words if head in ("test", "[") else []
        for k, w in enumerate(ws[:-1]):
            if w.lit in ("-v", "-R") and (ws[k + 1].lit is None or "[" in ws[k + 1].lit):
                self.fail(f"tests {w.lit} {ws[k + 1].raw}: bash evaluates a subscript in the name as arithmetic")
                return
        # builtins that take variable names: a name the check cannot read could be a[$(cmd)]
        names = []
        if head in ("read", "mapfile", "readarray"):
            valued = "adinNptu" if head == "read" else "dnOsuCc"
            k = 1
            while k < len(words):
                a = words[k].lit
                if a is not None and a.startswith("-") and len(a) > 1:
                    if a[-1] in valued:
                        k += 1  # its value
                    k += 1
                    continue
                names.append(words[k])
                k += 1
        elif head == "getopts" and len(words) > 2:
            names.append(words[2])
        elif head == "printf" and len(words) > 2 and words[1].lit == "-v":
            names.append(words[2])
        elif head == "unset":
            names = [w for w in words[1:] if not (w.lit or "").startswith("-")]
        elif head == "wait":
            names = [words[i + 1] for i, w in enumerate(words[:-1]) if w.lit == "-p"]
        for w in names:
            if w.lit is None or not re.fullmatch(r"[A-Za-z_]\w*(?:\[\d+\])?", w.lit):
                self.fail(f"gives {head} the name {w.raw}, which the check cannot read (a subscript in it is arithmetic)")
                return
        # unsetting PATH changes lookup as setting it does: with PATH unset or empty, bash runs a bare command
        # from the current folder (HOME likewise turns ~/… paths into /…, and the two folder names the check
        # reads as this repository, $NAME/… into /…). So do local/declare NAME with no
        # value, export -n and declare +x. Unsetting other names (GIT_ASKPASS, the OIDC names) only removes.
        # RUNNER_TEMP: a later docker -v "$RUNNER_TEMP/…" mount then follows an empty prefix (engineering#902).
        flags = "".join((w.lit or "") for w in words[1:] if (w.lit or "").startswith(("-", "+")))
        if head == "unset" or (head == "export" and "n" in flags) or \
                head in ("declare", "typeset", "local"):
            for w in words[1:]:
                name = scalar_name(w.lit)
                if (w.lit or "").startswith(("-", "+")) or name not in (
                        "PATH", "HOME", "GITHUB_ACTION_PATH", "GITHUB_WORKSPACE", "RUNNER_TEMP"):
                    continue
                if head in ("declare", "typeset", "local") and "=" in (w.lit or w.raw) and "+x" not in flags:
                    continue  # NAME=value: check_assign reads it
                self.fail(f"runs {head} {w.raw}, which unsets or hides {name} and changes what commands load or run")
                return
        if head == "let":
            self.fail("runs let, which evaluates its words as arithmetic; use (( )) on numbers")
            return
        if head in ("declare", "typeset", "local") and any(w.lit and re.fullmatch(r"-\w*i\w*", w.lit) for w in words[1:]):
            self.fail(f"runs {head} -i, which evaluates every value set later as arithmetic")
            return
        # a subscript in a name these builtins take is evaluated as arithmetic too
        if head in ("unset", "test", "[", "printf", "read", "declare", "local", "export", "readonly", "typeset"):
            for w in words[1:]:
                if re.match(r"""['"]?[A-Za-z_]\w*\[[^\]]*[$`]""", w.raw):
                    self.fail(f"passes {w.raw} to {head}: bash evaluates the subscript as arithmetic")
                    return
        # a loader name (IFS, BASH_ENV, PATH, …) set by ${NAME=…}/${NAME:=…} or by arithmetic ((IFS=0)): the
        # same change as NAME=… (.github#418 round 2 pre-push review)
        for w in c.assigns + c.words + c.arrays + [r[2] for r in c.redirs]:
            for m in re.finditer(r"\$\{([A-Za-z_]\w*):?=", w.raw):
                if DANGER.match(m.group(1)):
                    self.fail(f"sets {m.group(1)} with ${{{m.group(1)}=…}}, which changes what commands load or run")
                    return
        for text in self.arith_texts(c):
            for m in re.finditer(r"(?<![\w$])([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:(?:[-+*/%&|^]|<<|>>)?=(?!=)|\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)", text):
                name = m.group(1) or m.group(2)
                if DANGER.match(name):
                    self.fail(f"sets {name} in arithmetic, which changes what commands load or run")
                    return
        if self.where in ARITH_REVIEWED:
            return
        for text in self.arith_texts(c):
            # a $( ) in it is read as a command like any other
            for m in re.finditer(r"(?<![\w#])\$?\{?#?([A-Za-z_]\w*)", text):
                name = m.group(1)
                if not self.arith_safe(name, text):
                    self.fail(f"evaluates ${name} as arithmetic, and the check cannot show it holds a number (a value like a[$(cmd)] runs cmd)")
                    return

    def assoc(self, prefix):
        """${name[ of an associative array (declare -A name): its subscript is a string, not arithmetic."""
        name = re.sub(r"[^\w]", "", prefix)
        return any(c.words and c.words[0].lit in ("declare", "local", "typeset") and
                   any(w.lit and re.fullmatch(r"-\w*A\w*", w.lit) for w in c.words[1:]) and
                   any((w.lit or w.raw).split("=", 1)[0] == name for w in c.words[1:]) for c in self.cmds)

    def arith_safe(self, name, text, seen=()):
        if name in ("RANDOM", "LINENO", "SECONDS", "BASHPID", "PPID", "OPTIND", "EUID", "UID", "BASH_SUBSHELL"):
            return True
        if re.search(r"\$\{#" + name + r"\b", text) or re.search(r"\$#", text) and name == "#":
            return True
        if name in seen:
            return True  # its other values decide
        if self.validated(name):
            return True
        vals = self.assigned.get(name)
        loops = [c.loop_words for c in self.cmds if c.loop_words is not None and c.assigns and c.assigns[0].raw == name + "="]
        if not vals and not loops and not self.arith_set(name):
            return False
        for c in self.cmds:
            if c.loop_words is not None and c.assigns and c.assigns[0].raw == name + "=":
                if not all(w.lit is not None and re.fullmatch(r"\d+", w.lit) or self.indices(w) for w in c.loop_words):
                    return False
        loop_count = len(loops)
        for v in vals or []:
            if v is None:
                return False
            v = v.strip('"')
            if v == "" and loop_count:
                loop_count -= 1  # the loop's own marker
                continue
            if re.fullmatch(r"-?\d+|\$[?#]|\$\{#\w+(?:\[[@*]\])?\}", v):
                continue
            if v.startswith("$((") and v.endswith("))"):
                inner = v[3:-2]
                if "$(" in inner.replace("$((", "") or "`" in inner:
                    return False
                if all(self.arith_safe(n, inner, seen + (name,)) for n in re.findall(r"(?<![\w#])\$?\{?([A-Za-z_]\w*)", inner)):
                    continue
            return False
        return True

    def indices(self, w):
        """"${!name[@]}" of an indexed array: its indices, numbers."""
        m = re.fullmatch(r'"\$\{!([A-Za-z_]\w*)\[[@*]\]\}"', w.raw)
        return bool(m) and not self.assoc("${" + m.group(1) + "[")

    def arith_set(self, name):
        """Set inside (( )) (for (( i = 0; …)), ((n++))): a number."""
        return any(re.search(r"(?<!\w)" + name + r"\s*(?:[-+*/%]?=(?!=)|\+\+|--)", t) for c in self.cmds for t in self.arith_texts(c))

    def validated(self, name):
        """[[ "$NAME" =~ ^[0-9]+$ ]] || (exit, return, a *fail function, or NAME=digits): only digits pass."""
        pat = (r'\[\[\s+"?\$\{?' + name + r'\}?"?\s+=~\s+\^\(?\[0-9\]\+\)?\$\s+\]\]\s*\|\|\s*'
               r'(?:\{\s*)?(?:exit\b|return\b|\w*fail\b|die\b|' + name + r'=\d+\b)')
        return any(re.search(pat, t) for t in self.texts())

    def texts(self):
        st = self
        while st is not None:
            if getattr(st, "text", None):
                yield st.text
            st = getattr(st, "outer", None)

    def check_assign(self, w, prefix=False):
        text = w.lit if w.lit is not None else w.raw
        m = re.match(r"^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=", text)
        if not m:
            unq = re.match(r'^"([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=', w.raw)  # "NAME=$x"
            if unq:
                m = unq
            else:
                if self.where not in DYNAMIC_EXPORT_REVIEWED:
                    self.fail(f"sets {w.raw}, a name the check cannot read")
                return
        name = m.group(1)
        value = w.lit.split("=", 1)[1] if w.lit is not None else None
        if name == "IFS":
            # the check splits unquoted expansions on the default IFS: X=a/-c is one word to it, but two
            # (a and -c, an option) after IFS=/. Only as a prefix on read/mapfile does it change nothing else: on
            # a function, source or (in posix mode) a special builtin it stays set for the commands after it
            if prefix not in ("read", "mapfile", "readarray"):
                self.fail(f"sets {w.raw} other than as a prefix on read, which changes how expansions split into words")
            return
        if name in ("HOME", "XDG_CONFIG_HOME") and self.fresh_home(w):
            return
        if name in ("GITHUB_WORKSPACE", "RUNNER_TEMP") and \
                w.raw == f'{name}="$(cd -P "${{{name}}}" && pwd)"':
            return  # the same folder with its symlinks resolved
        if name == "AZURE_CONFIG_DIR" and AZ_DIR.fullmatch(w.raw.split("=", 1)[1]) and ".." not in re.split(r'[/"]', w.raw):
            note_azure_dir(self.ctx, w.raw.split("=", 1)[1])
            return
        ref = re.fullmatch(r'AZURE_CONFIG_DIR="\$\{?(\w+)\}?"', w.raw)
        if ref and ref.group(1) not in self.assigned and AZ_DIR.fullmatch(str(self.env.get(ref.group(1), ""))):
            note_azure_dir(self.ctx, self.env.get(ref.group(1), ""))
            return  # the job's own Azure CLI folder in the runner's temp dir (env: set it from runner.temp)
        if DANGER.match(name) and (name, value) not in ENV_NEUTRAL:
            self.fail(f"sets {name}, which changes what commands load or run")
        if re.fullmatch(r"GIT_CONFIG_KEY_\d+", name):
            pair = self.assigned.get("GIT_CONFIG_VALUE_" + name.rsplit("_", 1)[1]) or [None]
            pv = pair[0].strip('"\'') if len(pair) == 1 and pair[0] is not None and "$" not in pair[0] else None
            if value is None or not git_setting_ok(value, pv):
                self.fail(f"sets {w.raw}, a git setting that runs commands or the check cannot read")

    def fresh_home(self, w):
        """HOME="${X}/home" with X="$(mktemp -d)" set once, the folder named nowhere else in the text but in
        mkdir and in other such HOME/XDG_CONFIG_HOME assignments: an empty folder no step can have filled."""
        m = re.fullmatch(r'[A-Z_]+="(\$\{?(\w+)\}?/[\w.-]+)"', w.raw)
        if not m or self.assigned.get(m.group(2)) != ['"$(mktemp -d)"']:
            return False
        own = re.compile(r'(?:HOME|XDG_CONFIG_HOME)="' + re.escape(m.group(1)) + '"')
        for c in self.cmds:
            if c.words and c.words[0].lit == "mkdir":
                continue
            for x in c.words + c.assigns + [r[2] for r in c.redirs]:
                if m.group(1) in x.raw and not own.fullmatch(x.raw):
                    return False
        return True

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
        m = re.fullmatch(r'"([A-Za-z_]\w*)=([^"\\`\n\r]*)"', c.words[1].raw)
        if not m:
            return False
        if re.sub(r"\$\{?(?:GITHUB_WORKSPACE|RUNNER_TEMP)\}?", "", m.group(2)).count("$"):
            self.fail(f"writes $GITHUB_ENV with a value that expands ({c.words[1].raw}); a value can hold a newline and add names")
            return True
        if DANGER.match(m.group(1)) and not (m.group(1) == "AZURE_CONFIG_DIR" and AZ_DIR.fullmatch(m.group(2)) and ".." not in m.group(2).split("/")):
            self.fail(f"sets {m.group(1)} for later steps, which changes what they load or run")
        elif m.group(1) == "AZURE_CONFIG_DIR":
            note_azure_dir(self.ctx, m.group(2))
        return True

    def expand(self, text):
        return expand_text(text)

    def command(self, c, words, cwd):
        self.depth = getattr(self, "depth", 0) + 1
        try:
            if self.depth > 25:
                self.fail(f"runs {words[0].raw} through functions nested deeper than the check follows")
                return
            self.command_(c, words, cwd)
        finally:
            self.depth -= 1

    def command_(self, c, words, cwd):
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
        if name in TOOL_OPTS:
            if self.options_ok(name, words):
                self.writes_of(c, name, words, cwd)
            return
        if name in BUILTINS:
            return
        self.fail(f"runs {name}, which is not on the id-token allowlist")

    def run_path_word(self, c, words, cwd):
        head = words[0]
        nm = re.fullmatch(r"(.*)/node_modules/\.bin/([\w.-]+)", (head.lit if head.lit is not None else head.raw).strip('"'))
        if nm:
            prefix, base = self.strip_prefix(nm.group(1) or ".")
            # a $ that is left names a folder the check does not know; normpath would drop ~/.. before a ..
            known = ("$" not in prefix and "~" not in prefix
                     and "$" not in (head.lit or "").replace("${{ github.workspace }}", "")
                     and "~" not in (head.lit or ""))
            if base == "cwd":
                if cwd is None:
                    self.fail(f"runs {head.raw}, a node_modules tool after a cd the check cannot follow")
                    return
                prefix = os.path.join(os.path.relpath(cwd, self.ctx.root) if os.path.isabs(cwd) else cwd, prefix)
            prefix = os.path.normpath(prefix)
            if known and prefix in self.ctx.npm_ci and os.path.isfile(os.path.join(self.ctx.root, prefix, "package-lock.json")):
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
        first = 1 if runner.startswith("python") else 2  # python3 F A: sys.argv[1] is A; node F A: process.argv[2]

        def argv_write(k, folder=False, args=args, first=first):
            if not first <= k < first + len(args):
                return False
            self.record_write(args[k - first], cwd, f"{rel} writes it", folder=folder)
            return True
        _, runs_args = scan_file(ctx, path, self.where, cwd, self.env, runner, argv_write=argv_write,
                                 argv_key=tuple(w.raw for w in args))
        n = CODE_WRITE_REVIEWED.get(rel)
        if isinstance(n, dict):  # {subcommand: argument}: other subcommands write nothing
            sub = args[0].lit if args else None
            n = n.get(sub) if sub is not None else -1
            if n == -1:
                ctx.writes.append((None, f"{self.where} ({rel} with a subcommand the check cannot read)", "write"))
        if isinstance(n, int) and n >= 0:
            if n < len(args):
                self.record_write(args[n], cwd, f"{rel} writes into it")
            else:
                ctx.writes.append((None, f"{self.where} ({rel} with no folder argument)", "write"))
        if rel in NODE_RUNS_ARGS:
            name = NODE_RUNS_ARGS[rel]
            raw = next((w.raw.split("=", 1)[1] for w in c.assigns if w.raw.startswith(name + "=")), None)
            if raw is None and name in self.env:
                raw = str(self.env[name])
            if raw is not None and self.value_class(raw) != "outside":
                self.fail(f"runs {rel} with {name}={raw}, a file it writes outside the runner's temp dir or the check cannot place")
            if not args:
                self.fail(f"runs {rel} with no command")
            else:
                self.command(c, args, cwd)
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
        rest = wrapped_words(words)
        if rest is words:
            self.fail("runs command in a form the check cannot read")
            return
        self.command(c, rest, cwd)

    def cmd_builtin(self, c, words, cwd):
        rest = wrapped_words(words)
        if rest is words:
            self.fail("runs builtin in a form the check cannot read")
            return
        self.command(c, rest, cwd)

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
        if path not in self.sourced:
            self.sourced.add(path)
            scan_file(self.ctx, path, self.where, cwd, self.env, "source")

    cmd_dot = cmd_source

    def cmd_mapfile(self, c, words, cwd):
        if any((w.lit or "").startswith("-C") for w in words[1:]):
            self.fail("runs mapfile -C, which runs a callback")

    cmd_readarray = cmd_mapfile

    def cmd_declare(self, c, words, cwd):
        self.env_dump(c, words, cwd)
        for w in words[1:]:
            if w.lit is not None and re.fullmatch(r"-\w*n\w*", w.lit):
                self.fail(f"declares a name reference ({words[0].raw} {w.raw}), which the check does not follow")
            if w.lit is None and not w.raw.startswith("-") or "=" in (w.lit or ""):
                self.check_assign(w)

    cmd_local = cmd_typeset = cmd_export = cmd_readonly = cmd_declare

    def cmd_openssl(self, c, words, cwd):
        """openssl dgst -sha256|-sha512 [-binary] [FILE…] and openssl base64 [-A] [-d]: digests and encoding."""
        args = [w.lit for w in words[1:]]
        for w in words[2:]:
            if w.lit is None and self.may_be_option(w):
                self.fail(f"passes {w.raw} to openssl, which could expand to an option")
                return
        opts = [a for a in args if a is not None and a.startswith("-")]
        if args[:1] == ["dgst"] and all(a in ("-sha256", "-sha512", "-binary") for a in opts):
            return
        if len(args) == 3 and args[:2] == ["rand", "-hex"] and re.fullmatch(r"\d{1,3}", args[2] or ""):
            return  # random hex digits (a here-doc delimiter)
        if args[:1] == ["base64"] and len(args) == len(opts) + 1 and None not in args and all(a in ("-A", "-d") for a in opts):
            return
        self.fail(f"runs openssl {' '.join(a or '?' for a in args[:3])}, a form the check does not allow")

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
        else:
            self.ctx.token.append(f"{self.where} (env prints the environment)")

    def cmd_shopt(self, c, words, cwd):
        # an allowlist (.github#418): expand_aliases turns aliases into commands, and shopt -o sets the set -o
        # options (posix, keyword); only these glob and error options, and -o only with SAFE_SHOPT names
        flags = "".join(w.lit[1:] for w in words[1:] if w.lit and w.lit.startswith("-"))
        for w in words[1:]:
            if w.lit is None:
                self.fail(f"runs shopt {w.raw}, an option the check cannot read")
                return
            if w.lit.startswith("-"):
                if set(w.lit[1:]) - set("supqo"):
                    self.fail(f"runs shopt {w.lit}, which is not on the id-token allowlist")
                    return
                continue
            if w.lit not in (SAFE_SHOPT if "o" in flags else SAFE_SHOPT_S):
                self.fail(f"runs shopt {w.lit}, an option that is not on the id-token allowlist")
                return

    def cmd_set(self, c, words, cwd):
        if len(words) == 1:
            self.env_dump(c, words, cwd)
            return
        problem = set_opts_problem([w.lit for w in words[1:]])
        if problem:
            self.fail(f"runs set {problem}, which the check does not allow")

    def cmd_compgen(self, c, words, cwd):
        self.env_dump(c, words, cwd)

    def env_dump(self, c, words, cwd):
        """set, declare -p, export -p, typeset -p and compgen -e with no names print the environment."""
        names = [w for w in words[1:] if not (w.lit or "x").startswith(("-", "+"))]
        if names or words[0].lit == "readonly":
            return
        if len(words) == 1 or any(w.lit is not None and re.fullmatch(r"-\w*[px]\w*", w.lit) for w in words[1:]) or \
                (words[0].lit == "compgen" and any(w.lit and "e" in w.lit for w in words[1:])):
            self.ctx.token.append(f"{self.where} ({words[0].lit} prints the environment)")

    def cmd_bash(self, c, words, cwd):
        if words[0].lit == "sh":
            self.fail("runs sh, which runs dash on ubuntu runners: dash reads shell text differently from bash (the check reads bash), so use bash")
            return
        i = 1
        while i < len(words) and (words[i].lit or "").startswith("-"):
            opt = words[i].lit
            if re.fullmatch(r"-[euxv]*o", opt) and i + 1 < len(words):
                if words[i + 1].lit not in SAFE_SHOPT:
                    self.fail(f"runs {words[0].lit} {opt} {words[i + 1].raw}, an option the check does not allow")
                    return
                i += 2
                continue
            if opt == "-c" and i + 1 < len(words):
                if words[i + 1].lit is None:
                    self.fail(f"runs {words[0].lit} -c with code the check cannot read ({words[i + 1].raw})")
                else:
                    # the code runs with the words after it as $0, $1, …: "$@" in it fails as at the top level
                    check_text(self.ctx, words[i + 1].lit, f"{self.where} ({words[0].lit} -c)", cwd, None, self.env, self)
                return
            if not re.fullmatch(r"-[euxvo]+|--noprofile|--norc|-e?u?o", opt) or "c" in opt.lstrip("-") and not opt.startswith("--"):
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

    def module_dir(self, lang, words, folder):
        """python puts the script's folder (the current folder for -c and stdin) first on sys.path, unless
        -I or -P: every file under it is code the job may import."""
        if not lang.startswith("python") or any(re.fullmatch(r"-\w*[IP]\w*", w.lit or "") for w in words[1:3]):
            return
        if folder is None:
            self.fail(f"runs {words[0].lit} in a folder the check does not know; add -I")
            return
        self.ctx.runs.append((os.path.relpath(folder, os.path.realpath(self.ctx.root)) + "/*", self.where))

    def code(self, c, words, cwd, lang, opts_ok, exts, inline=()):
        if lang == "python":
            opts = []
            for w in words[1:]:
                if not (w.lit or "").startswith("-") or w.lit in ("-", "-c"):
                    break
                opts.append(w.lit)
            if not any(re.fullmatch(r"-\w*I\w*", o) for o in opts):
                # without -I python imports from the script's folder (or the current one) and reads PYTHON* names
                self.fail(f"runs {words[0].lit} without -I, which loads modules from the script's or current folder")
                return
        i = 1
        while i < len(words) and (words[i].lit or "").startswith("-") and words[i].lit != "-":
            if words[i].lit in inline and i + 1 < len(words):
                self.module_dir(lang, words, cwd)
                if words[i + 1].lit is None:
                    self.fail(f"runs {words[0].lit} {words[i].lit} with code the check cannot read ({words[i + 1].raw})")
                else:
                    rest_args = words[i + 2:]

                    def argv_write(k, folder=False, args=rest_args):
                        # python3 -I -c CODE A B: sys.argv[1] is A (python stops reading options at -c)
                        if not 1 <= k < 1 + len(args):
                            return False
                        self.record_write(args[k - 1], cwd, f"{words[0].lit} code writes it", folder=folder)
                        return True
                    scan_code(self.ctx, lang, words[i + 1].lit, f"{self.where} ({words[0].lit} {words[i].lit})",
                              argv_write=argv_write if lang.startswith("python") else None, cwd=cwd)
                return
            if words[i].lit not in opts_ok:
                self.fail(f"runs {words[0].lit} {words[i].raw}, which is not on the id-token allowlist")
                return
            i += 1
        if i >= len(words) or words[i].lit == "-":
            body = next((r[3] for r in c.redirs if r[0] in ("<<", "<<-") and r[3] is not None), None)
            if body is not None and not body[1]:
                # python3 - A B: sys.argv[1] is A; node - A B: process.argv[2] is A
                args = words[i + 1:] if i < len(words) else []
                first = 1 if lang.startswith("python") else 2

                def argv_write(k, folder=False, args=args, first=first):
                    if not first <= k < first + len(args):
                        return False
                    self.record_write(args[k - first], cwd, f"{words[0].lit} code writes it", folder=folder)
                    return True
                scan_code(self.ctx, lang, body[0], f"{self.where} (here-doc)", argv_write=argv_write, cwd=cwd)
                self.module_dir(lang, words, cwd)
                return
            self.fail(f"runs {words[0].lit} on its input, which the check cannot read")
            return
        path = self.resolve(words[i], cwd)
        if path is None or not path.endswith(exts):
            self.fail(f"runs {words[0].lit} {words[i].raw}, which is not a {'/'.join(exts)} file in this repository")
            return
        self.module_dir(lang, words, os.path.dirname(path))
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
            p, base = self.strip_prefix(prefix)
            if "$" in p or "~" in p or "$" in prefix.replace("${{ github.workspace }}", "") or "~" in prefix:
                self.fail(f"runs npm ci in {prefix}, a folder name with a $ or ~ in it")
                return
            if base == "cwd":
                if cwd is None:
                    self.fail(f"runs npm ci after a cd the check cannot follow")
                    return
                p = os.path.join(os.path.relpath(cwd, self.ctx.root) if os.path.isabs(cwd) else cwd, p)
            self.ctx.npm_ci.add(os.path.normpath(p))
            # npm reads its config and the lock from the prefix: a step that writes them changes what npm runs
            for name in (".npmrc", "package.json", "package-lock.json", "npm-shrinkwrap.json"):
                self.ctx.runs.append((os.path.normpath(os.path.join(p, name)), self.where))

    def cmd_docker(self, c, words, cwd):
        sub = words[1].lit if len(words) > 1 else None  # a global option (-H, --config, …) is no subcommand: it fails
        seg = " ".join(w.raw for w in words)
        if sub in ("run", "create"):
            for problem in docker_problems(seg, self.env, "\n".join(" ".join(w.raw for w in x.assigns + x.words) for x in self.cmds)):
                self.fail(problem)
            if re.search(r"(?:-v|--volume|--mount)[\s=]*[\"']?[^\s\"']*\$\{?RUNNER_TEMP", seg):
                self.ctx.mount = True
        elif sub not in {"pull", "logs", "rm", "stop", "kill", "ps", "inspect", "wait", "version", "info", "images", "--version"}:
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
        if target is not None and self.dir_of(target, cwd) is None and target.raw not in self.clone_dests() and \
                not (target.lit and re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", target.lit) and ".." not in target.lit.split("/")):
            self.fail(f"runs git -C {target.raw}, a repository whose config the check cannot read (only one this text clones)")
            return
        # .github#418 round 3: git reads .git/config (core.fsmonitor, filters, credential helpers run programs) in
        # the repository it finds from its folder up: no step may write any of them but git itself
        if target is None:
            self.git_config_read(cwd)
        elif self.dir_of(target, cwd) is not None:
            self.git_config_read(self.dir_of(target, cwd))
        elif target.raw in self.clone_dests() and not (target.lit and cwd is not None and not target.lit.startswith("/")):
            self.ctx.runs.append(("@outside/.git/config", self.where))
        if target is not None and target.lit and cwd is not None and self.dir_of(target, cwd) is None:
            # a workspace folder a step makes (a checkout path): git reads its .git/config, so no step may write
            # into it but git itself
            rel = os.path.relpath(os.path.normpath(os.path.join(cwd, target.lit)), os.path.realpath(self.ctx.root))
            self.ctx.runs.append((rel + "/.git/config", self.where))
        elif target is not None and target.lit and cwd is None:
            self.fail(f"runs git -C {target.raw} where the check does not know the folder")
            return
        skip_value = False
        for k, w in enumerate(args):
            opt = (w.lit or "").split("=", 1)[0]
            if skip_value and w.lit != "--":
                skip_value = False
                continue  # the value of --branch, -m, … : git reads it as that value
            skip_value = False
            if sub != "config" and w.lit is not None and w.lit.startswith("-") and w.lit != "--":
                if sub == "clone" and re.fullmatch(r"-c[^=\s]+=.*", w.lit):
                    pass  # -cKEY=VALUE: git_setting_ok reads it below
                else:
                    why = git_option_problem(sub, w.lit)
                    if why == "value":
                        skip_value = True
                    elif why is not None:
                        self.fail(f"runs {why}, an option that is not on the id-token allowlist for git {sub}")
                        return
            if git_refused_long(w.lit) or \
                    (opt.startswith("--") and len(opt) > 2 and opt != "--config" and "--config".startswith(opt)) or \
                    (sub == "grep" and re.fullmatch(r"-\w*O.*", w.lit or "")) or \
                    (sub == "rebase" and re.fullmatch(r"-\w*x.*", w.lit or "")):
                self.fail(f"runs git {sub} {w.raw}, an option that runs a program, writes a file or loads hooks")
                return
            if opt == "--config" or (sub == "clone" and (w.lit or "").startswith("-c") and len(w.lit) > 2):
                kv = w.lit.split("=", 1)[1] if opt == "--config" and "=" in w.lit else \
                    w.lit[2:] if opt != "--config" else (args[k + 1].lit if k + 1 < len(args) else None)
                if kv is None or not git_setting_ok(kv.split("=", 1)[0], kv.split("=", 1)[1] if "=" in kv else "true"):
                    self.fail(f"runs git {sub} {w.raw}, a setting that runs commands or the check cannot read")
                    return
            if sub == "clone" and w.lit == "-u":
                self.fail("runs git clone -u, which runs a program")
                return
            if sub == "config" and k == len(args) - 1 and k:
                continue  # git config KEY VALUE: git reads the word after the key as the value
            if w.lit is None and self.may_be_option(w):
                self.fail(f"passes {w.raw} to git {sub}, which could expand to an option; put -- before it")
                return
            if w.lit == "--":
                break
        if sub == "config":
            self.git_config(args)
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
                        self.ctx.writes.append((None, f"{self.where} (git {sub} -- {a.raw})", "git"))
                    else:
                        self.record_write(a, cwd if target is None else self.dir_of(target, cwd), f"git {sub} -- {a.raw}", kind="git")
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
                    self.ctx.writes.append((None, f"{self.where} (git clone)", "git"))
                else:
                    self.record_write(dest, cwd, "git clone", kind="git")
                return
            if target is not None:
                self.record_write(target, cwd, f"git -C {target.raw} {sub}", kind="git")
            else:
                self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (git {sub})", "git"))
            return
        self.fail(f"runs git {sub}, which is not on the id-token allowlist")

    def git_config(self, args):
        """git config: reading, unsetting, or setting a key git_setting_ok allows. --file, --blob and --system fail."""
        lits = [w.lit for w in args]
        if None in lits[:-1] or (lits and lits[-1] is None and len(lits) < 2):
            self.fail("runs git config with a key or option the check cannot read")
            return
        lits = [a if a is not None else "\0value" for a in lits]
        rest = [a for a in lits if a not in ("--local", "--global", "--worktree", "--bool", "--int", "--path",
                                               "--type=bool", "--type=int", "--null", "-z", "--name-only", "--show-origin")]
        if rest[:1] in (["list"], ["get"], ["-l"], ["--list"], ["--get"], ["--get-all"], ["--get-regexp"],
                        ["unset"], ["--unset"], ["--unset-all"]):
            return
        if rest[:1] == ["set"]:
            rest = rest[1:]
        if rest[:1] in (["--add"], ["--replace-all"]):
            rest = rest[1:]
        if len(rest) != 2 or rest[0].startswith("-") or not git_setting_ok(rest[0], None if rest[1] == "\0value" else rest[1]):
            self.fail(f"runs git config {' '.join(lits)}, a setting or form the check does not allow")

    def outside_git_risk(self, raw, depth=0):
        """A path in the runner's temp dir: 'git' if a part of it is .git (after quotes and backslashes go),
        'unknown' if a part past its base variable expands, else 'safe'."""
        v = (raw or "").strip()
        m = re.match(r'^"?\$\{\{\s*runner\.temp\s*\}\}(.*)$', v) or re.match(r'^"?\$\{?(RUNNER_TEMP|GITHUB_OUTPUT|GITHUB_STEP_SUMMARY|GITHUB_STATE)\}?(.*)$', v) or \
            re.match(r'^"?\$\(\s*mktemp(?:\s+-[dtuq]+)*(?:\s+"?\$\{?RUNNER_TEMP\}?/(?!\.git\b)[\w-][\w.-]*"?)?\s*\)(.*)$', v)
        if m:
            tail = m.groups()[-1]
        else:
            m = re.match(r'^"?\$\{?([A-Za-z_]\w*)\}?(.*)$', v)
            if m and depth < 4:
                vals = self.assigned.get(m.group(1)) or ([str(self.env[m.group(1)])] if m.group(1) in self.env else None)
                if not vals or None in vals:
                    return "unknown"
                worst = "safe"
                for val in vals:
                    r = self.outside_git_risk(val.strip('"') + m.group(2), depth + 1)
                    worst = r if r == "git" or worst == "safe" else worst
                return worst
            tail = v
        if re.search(r"[$`]", tail):
            return "unknown"
        clean = re.sub(r"""["'\\]""", "", tail)
        return "git" if ".git" in clean.split("/") else "safe"

    def git_config_read(self, folder):
        """git (or gh, which runs git) in folder: it reads .git/config there or in the first folder above it."""
        root = os.path.realpath(self.ctx.root)
        if folder is None:
            self.ctx.runs.append(("./*", self.where))
            self.ctx.runs.append(("@outside/.git/config", self.where))
            return
        rel = os.path.relpath(folder, root)
        if rel == ".." or rel.startswith("../"):
            self.ctx.runs.append(("@outside/.git/config", self.where))
            return
        while True:
            self.ctx.runs.append((os.path.normpath(os.path.join(rel, ".git/config")), self.where))
            if rel in (".", ""):
                break
            rel = os.path.dirname(rel) or "."

    def clone_dests(self):
        """The raw words this text clones into (git clone … DEST), the only folders git -C may name outside the
        workspace: git wrote their config itself."""
        out = set(self.outer.clone_dests()) if getattr(self, "outer", None) is not None else set()
        for c in self.cmds:
            ws = c.words
            names = [w.lit for w in ws]
            sub = "clone" if "clone" in names else "init" if "init" in names else None
            if sub and (names[:1] == ["git"] or (names and names[0] in self.funcs)):
                pos = [w for k, w in enumerate(ws[names.index(sub) + 1:], names.index(sub) + 1)
                       if not (w.lit or "").startswith("-") and ws[k - 1].lit not in GIT_VALUE_OPTS]
                if pos:
                    out.add(pos[-1].raw)
        return out

    def cmd_gh(self, c, words, cwd):
        self.cli_writes("gh", words, cwd)
        self.git_config_read(cwd)  # gh runs git to find the repository and for clone, checkout and sync
        args = [w.lit for w in words[1:]]
        if not args or args[0] is None:
            self.fail("runs gh with a subcommand the check cannot read")
            return
        if args[0] in ("extension", "ext", "alias", "codespace", "cs") or args[:2] == ["config", "set"]:
            self.fail(f"runs gh {args[0]}, which is not on the id-token allowlist")
            return
        if args[:2] in (["repo", "clone"], ["gist", "clone"], ["repo", "fork"], ["repo", "create"]) and (
                "--" in args or any((a or "").startswith("--clone") for a in args[2:])):
            # gh passes the words after -- to git clone, and fork/create --clone clone with git's defaults
            self.fail(f"runs gh {args[0]} {args[1]} with -- or --clone, which passes options to git clone unread")
            return
        if args[:2] in (["pr", "checkout"], ["pr", "co"], ["repo", "sync"]):
            self.ctx.writes.append((None, f"{self.where} (gh {args[0]} {args[1]})", "write"))
            return
        if args[:2] in (["release", "download"], ["run", "download"], ["repo", "clone"], ["gist", "clone"]):
            out = None
            folder = False
            for flag in ("-D", "--dir", "-O", "--output"):
                if flag in args and args.index(flag) + 2 <= len(args):
                    out = words[1 + args.index(flag) + 1]
                    folder = flag in ("-D", "--dir")
            if args[1] == "clone":
                pos = [w for w in words[3:] if not w.raw.startswith("-")]
                out = pos[1] if len(pos) > 1 else None
            if out is None:
                self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (gh {args[0]} {args[1]})", "write"))
            else:
                self.record_write(out, cwd, f"gh {args[0]} {args[1]}", folder=folder or args[1] in ("clone", "download") and args[0] != "release")

    WRITE_OPT = re.compile(r"--?(?:o|O|D|f|d|p|output|output-file|output-dir|file|dir|directory|destination|path|"
                           r"download-path|archive|log-file|cache-dir)(?:=.*)?$")

    def cli_writes(self, name, words, cwd):
        """gh and az: options that name a file or folder to write, or a word that could expand to one, count as a
        write to the whole workspace (the check does not follow each subcommand's options)."""
        for k, w in enumerate(words[1:], 1):
            a = w.lit
            prev = words[k - 1].lit if k > 1 else None
            if a == "--":
                return
            if a is None and (prev is None or not prev.startswith("-")) and self.may_be_option(w):
                self.ctx.writes.append((None, f"{self.where} ({name} {w.raw}, which could expand to an option)", "write"))
                return
            if a is not None and self.WRITE_OPT.match(a) and not (name == "az" and a in ("-o", "--output")) and \
                    not (name == "gh" and a in ("-f", "-p")):
                if "=" not in a and k + 1 < len(words) and a.startswith("-") and not (words[k + 1].lit or "").startswith("-"):
                    self.record_write(words[k + 1], cwd, f"{name} {a}")
                    continue
                self.ctx.writes.append((None, f"{self.where} ({name} {a})", "write"))
                return

    def cmd_az(self, c, words, cwd):
        self.cli_writes("az", words, cwd)
        args = [w.lit for w in words[1:]]
        safe_set = args[:2] == ["config", "set"] and all(a in ("extension.use_dynamic_install=no", "core.collect_telemetry=false", "core.only_show_errors=true") for a in args[2:] if a != ">/dev/null")
        if (args[:2] in (["extension", "add"], ["extension", "update"], ["config", "set"]) and not safe_set) or args[:1] in (["upgrade"], ["bicep"]) \
                or args[:2] == ["aks", "install-cli"] or any(a is None or a.endswith(".bicep") or a.endswith(".bicepparam") for a in args if a and a.endswith(("bicep", "bicepparam"))):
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
                self.record_write(out, cwd, "az download", folder=any(a and a.endswith("download-batch") for a in args))

    CURL_SHORT_VALUE = set("oDcKdHuXAebTwxrmEFCYyzUQPt")  # short options that take a value
    # curl options the check allows, by exact name: curl takes any unique prefix of a long option (--conf is
    # --config) and has options that load code (--engine) or config, so anything else fails
    CURL_SHORT_OK = set("fsSLvIiGg46#oDwXHdrmuAe")
    CURL_LONG_FLAGS = {"--fail", "--fail-with-body", "--silent", "--show-error", "--location", "--verbose", "--head",
                       "--include", "--get", "--compressed", "--retry-all-errors", "--retry-connrefused", "--globoff",
                       "--ipv4", "--ipv6", "--no-progress-meter", "--http1.1", "--http2", "--tlsv1.2", "--tlsv1.3",
                       "--remote-name", "--remote-name-all", "--remote-header-name", "--location-trusted"}
    CURL_LONG_VALUES = {"--retry", "--retry-delay", "--retry-max-time", "--max-time", "--connect-timeout", "--header",
                        "--data", "--data-binary", "--data-raw", "--data-urlencode", "--request", "--user-agent",
                        "--output", "--write-out", "--url", "--proto", "--proto-redir", "--range", "--max-filesize",
                        "--dump-header", "--oauth2-bearer", "--referer", "--form-string", "--json", "--user"}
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
                if a == "--":
                    i += 1
                    continue
                if name not in self.CURL_LONG_FLAGS and name not in self.CURL_LONG_VALUES:
                    self.fail(f"runs curl {name}, an option the check does not allow (only exact names it lists)")
                    return
                if name in self.CURL_LONG_VALUES and "=" not in a and name not in self.CURL_LONG_WRITE and name != "--write-out":
                    i += 2
                    continue
                if name == "--write-out":
                    value = attached if "=" in a else (words[i + 1].lit if i + 1 < len(words) else "")
                    if value is None or "%output" in value or value.startswith("@"):
                        self.fail("runs curl --write-out with %output{file} or a format the check cannot read")
                    i += 1 if "=" not in a else 0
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
                    if ch not in self.CURL_SHORT_OK:
                        self.fail(f"runs curl -{ch}, an option the check does not allow")
                        return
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
                        elif ch == "w" and (value is None or value.lit is None or "%output" in value.lit or value.lit.startswith("@")):
                            self.fail("runs curl -w with %output{file} or a format the check cannot read")
                        elif ch in ("o", "D", "c") and value is not None and value.lit not in ("-", "/dev/null"):
                            self.record_write(value, cwd, f"curl -{ch}")
                        break
                    k += 1
            i += 1

    def cmd_wget(self, c, words, cwd):
        args = [w.lit for w in words[1:]]
        for k, a in enumerate(args):
            if a is None:
                if not (k and args[k - 1] in ("-O", "--output-document")) and self.may_be_option(words[k + 1]):
                    self.fail(f"passes {words[k + 1].raw} to wget, which could expand to an option")
                    return
            elif a.startswith("-") and a not in ("-q", "-O", "-qO", "--quiet", "--output-document", "-nv") and \
                    not re.fullmatch(r"--(?:tries|timeout)=\d+", a):
                if re.fullmatch(r"-qO.+|-O.+", a):
                    self.fail(f"runs wget {a}; give -O its file as the next word")
                else:
                    self.fail(f"runs wget {a}, an option the check does not allow")
                return
        if "-qO" in args:
            args = ["-O" if a == "-qO" else a for a in args]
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
                # {} is each file found: a write to it can land on any file under the start folders
                inner = [Word(x.raw, None, x.subs, True, x.quoted) if "{}" in x.raw else x for x in words[k + 1:end]]
                self.command(c, inner, None if w.lit in ("-execdir", "-okdir") else cwd)
                k = end + 1
                continue
            if w.lit in ("-fprint", "-fprint0", "-fprintf", "-fls"):
                self.fail(f"runs find {w.lit}, which writes files the check does not follow")
            k += 1

    def writes_of(self, c, name, words, cwd):
        """Files a plain tool writes: tee FILE…, cp/mv/ln … DEST (the last word), tar -f FILE (create) or the
        -C DIR / current folder (extract)."""
        args = words[1:]
        lits = [w.lit for w in args]
        pos = [w for w in args if w.lit is None or not w.lit.startswith("-") or w.lit == "-"]
        if name in ("mkdir", "touch") and pos:
            for w in pos:
                self.ctx.temp_writes.append((w.raw, self.where, name))
        elif name == "tee":
            for w in pos:
                self.record_write(w, cwd, "tee")
        elif name in ("cp", "mv", "ln") and pos:
            if any(w.glob for w in pos):
                # {src,dest} or a glob expands to several words, the destination among them
                self.ctx.writes.append((None, f"{self.where} ({name} with a word that expands)", "write"))
                return
            dest = pos[-1]
            if name == "ln" and len(pos) == 1:
                # ln [-s] SRC: the link is made in the current folder, named after SRC
                base = os.path.basename((dest.lit or "").rstrip("/"))
                if not base or cwd is None:
                    self.ctx.writes.append((None, f"{self.where} (ln {dest.raw} into the current folder)", "write"))
                else:
                    self.ctx.writes.append((os.path.relpath(os.path.join(cwd, base), os.path.realpath(self.ctx.root)),
                                            f"{self.where} (ln {dest.raw})", "write"))
                    self.ctx.symlink = True
                return
            self.record_write(dest, cwd, name, folder=name == "mv" or (name == "cp" and any(a and re.fullmatch(r"-\w*[aRr]\w*|--recursive|--archive", a) for a in lits)))
            if name == "ln" and any(a and re.fullmatch(r"-\w*s\w*", a) for a in lits):
                self.ctx.symlink = True
            if name == "cp" and any(a and re.fullmatch(r"-\w*[aRrPd]\w*", a) for a in lits):
                if any(self.resolve(src, cwd, must_exist=False) is None or self.has_links(src, cwd) for src in pos[:-1]):
                    self.ctx.symlink = True
            if name == "mv":
                self.ctx.symlink = True
        elif name == "tar":
            # tar's first word may be its mode letters without a dash (tar xzf a.tgz)
            first = lits[0] if lits else None
            letters = "".join(a.lstrip("-") for a in lits if a and (a.startswith("-") or a is first))
            if first and not first.startswith("-") and not re.fullmatch(r"[cxtzjvfCO]+", first):
                self.fail(f"runs tar {first}, a mode the check does not read")
                return
            values = [w for k, w in enumerate(args) if k > 0 and lits[k - 1] and lits[k - 1].lstrip("-").endswith(("f", "C"))]
            if "f" in letters and "C" in letters and len(values) < 2:
                self.fail("runs tar with -f and -C in a form the check does not read")
                return
            fval = next((args[k + 1] for k, a in enumerate(lits) if a and a.lstrip("-").endswith("f") and k + 1 < len(args) and (a.startswith("-") or k == 0)), None)
            cval = next((args[k + 1] for k, a in enumerate(lits) if a == "-C" and k + 1 < len(args)), None)
            if sum(1 for a in lits if a and (a == "-C" or a.startswith("--directory"))) + ("C" in (first or "") and not (first or "").startswith("-")) > 1:
                self.fail("runs tar with more than one -C; each one moves where later files land")
                return
            if any(a and a.startswith("--directory") for a in lits):
                self.fail("runs tar --directory; use -C DIR")
                return
            if "x" in letters:
                self.ctx.symlink = True
                if "O" in letters:
                    return  # to standard output
                if cval is None:
                    self.ctx.writes.append((None if cwd is None else os.path.relpath(cwd, os.path.realpath(self.ctx.root)), f"{self.where} (tar x)", "write"))
                else:
                    self.record_write(cval, cwd, "tar x", folder=True)
            elif "c" in letters and fval is not None and fval.lit != "-":
                self.record_write(fval, cwd, "tar c")

    def options_ok(self, name, words):
        """Every option of a plain tool is one TOOL_OPTS lists for it, and no non-literal word could be one."""
        flags, valued, longs = TOOL_OPTS[name]
        i, ended = 1, False
        while i < len(words):
            w = words[i]
            a = w.lit
            if ended or (a is not None and not a.startswith("-")) or a == "-":
                i += 1
                continue
            if a is None:
                if name in OPTION_SENSITIVE and self.may_be_option(w):
                    self.fail(f"passes {w.raw} to {name}, which could expand to an option; put -- before it")
                    return False
                i += 1
                continue
            if a == "--":
                ended = True
            elif a.startswith("--"):
                if a.split("=", 1)[0] not in longs and a not in longs:
                    self.fail(f"runs {name} {a}, an option the check does not allow")
                    return False
                if a in ("--arg", "--argjson"):
                    i += 3  # NAME VALUE
                    continue
            else:
                k = 1
                while k < len(a):
                    ch = a[k]
                    if ch in valued:
                        if k + 1 == len(a):
                            i += 1  # the value is the next word
                        break
                    if ch not in flags:
                        self.fail(f"runs {name} {a}, an option the check does not allow")
                        return False
                    k += 1
            i += 1
        return True

    def may_be_option(self, w, seen=()):
        """A non-literal word whose value could start with -: not a quoted value that starts with a literal
        character, a runner path variable or a variable only ever set to something that does not start with -."""
        # the literal text before the first expansion, quotes and backslashes removed: '-'"$X" and \-"$X" start
        # with a dash as -"$X" does
        head = re.split(r"(?<!\\)[$`]", w.raw, maxsplit=1)[0]
        head = re.sub(r"\\(.)", r"\1", head.replace("'", "").replace('"', ""))
        if head:
            return head[0] == "-"
        raw = w.raw.strip('"')
        m = re.match(r"\$\{?([A-Za-z_]\w*)\}?", raw)
        if not m:
            return True
        name = m.group(1)
        if name in seen:
            return True
        if name in ("RUNNER_TEMP", "GITHUB_WORKSPACE", "HOME", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY", "GITHUB_ENV",
                    "GITHUB_ACTION_PATH", "PWD", "TMPDIR", "GITHUB_SERVER_URL", "GITHUB_API_URL", "GITHUB_REPOSITORY",
                    "GITHUB_SHA", "GITHUB_REF", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"):
            return False
        if self.is_script_dir(name) or self.is_root_dir(name):
            return False
        vals = self.assigned.get(name) or ([str(self.env[name])] if name in self.env else [])
        if not vals or any(v is None for v in vals):
            return True
        for v in vals:
            v = v.strip('"\'')
            if v.startswith("-") or not v:
                return True
            if v[0] == "$" and not re.match(r"\$\(\s*(?:mktemp|cd |pwd|dirname|basename|realpath)", v) and self.may_be_option(Word(v, None, [], False, False), seen + (name,)):
                return True
        return False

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


def py_place_write(ctx, where, rel, kind, val, cwd, argv_write, folder=False):
    """A file python code writes (py_ast_problems): a literal path or an argument is placed like a shell write; any
    other path could be $GITHUB_ENV, ~/.gitconfig or .git/config, so it fails (.github#418 round 3)."""
    root = os.path.realpath(ctx.root)
    if kind == "runner":
        return
    if kind == "argv" and argv_write is not None and argv_write(val, folder):
        return
    if kind == "lit":
        parts = val.split("/")
        if ".git" in parts:
            ctx.fail(where, f"python code writes {val}, into a .git folder git reads config from")
            return
        if ".." not in parts and (val in ("/dev/null", "/dev/stdout", "/dev/stderr") or val.startswith("/tmp/")):
            if folder:
                ctx.writes.append(("@outside", f"{where} (python code writes into {val})", "write"))
            return
        if val.startswith(("/", "~")):
            ctx.fail(where, f"python code writes {val}, outside the workspace and the runner's temp dir")
            return
        if cwd is not None and ".." not in parts:
            ctx.writes.append((os.path.relpath(os.path.normpath(os.path.join(cwd, val)), root), f"{where} (python code writes {val})", "write"))
            return
    what = f"sys.argv[{val}]" if kind == "argv" else val
    if rel in CODE_WRITE_REVIEWED:
        ctx.writes.append((None, f"{where} (python code writes {what})", "write"))
        return
    ctx.fail(where, f"python code writes {what}, a path the check cannot place (only a literal path or an argument of the run is placed)")


def scan_code(ctx, lang, code, where, path=None, github_script=False, argv_write=None, cwd=None):
    """node or python code: no package manager, shell or path subprocess; no $GITHUB_ENV/$GITHUB_PATH write
    unless the file is reviewed; local imports are read too."""
    rel = os.path.relpath(path, os.path.realpath(ctx.root)) if path else None
    npm_tar = False
    if lang == "node":
        # .github#418 round 2: node code is too dynamic to read for what it starts (process.execve,
        # globalThis['ev' + 'al']); only files reviewed by hand, pinned by content, may run in an id-token job
        if path is None:
            ctx.fail(where, "runs node code inline (node -e, a here-doc or github-script); only a reviewed file in "
                            "NODE_REVIEWED may run in an id-token job")
        else:
            with open(path, "rb") as handle:
                digest = hashlib.sha256(handle.read()).hexdigest()
            npm_tar = rel in NPM_TAR_REVIEWED and NODE_REVIEWED.get(rel) == digest
            if NODE_REVIEWED.get(rel) != digest:
                ctx.fail(where, f"runs {rel}, a node file not reviewed in NODE_REVIEWED at this content (sha256 {digest}); "
                                "review every process it starts and file it writes, then pin it there")
    elif lang.startswith("python"):
        writes = []
        for problem in py_ast_problems(code, writes):
            ctx.fail(where, problem)
        for w in sorted(set(writes), key=str):
            py_place_write(ctx, where, rel, w[0], w[1], cwd, argv_write, folder=len(w) > 2 and w[2])
    for problem in code_problems(lang, code, github_script, rel in CODE_EXEC_REVIEWED):
        if npm_tar and problem == NAMED_AT_RUN_TIME:
            continue
        ctx.fail(where, problem)
    if SYMLINK_CODE.search(code):
        ctx.symlink = True
    if TOKEN_READ.search(code):
        ctx.token.append(f"{where} ({lang} code)")
    rest = code
    if argv_write is not None and lang == "node":
        # inline code: a write to its own argument is placed by that word; any other write is not
        for m in ARGV_WRITE.finditer(code):
            if not argv_write(int(m.group(1) or m.group(2))):
                ctx.writes.append((None, f"{where} ({lang} code that writes an argument the check cannot place)", "write"))
        rest = ARGV_WRITE.sub("", code)
    # const NAME = process.env.GITHUB_STEP_SUMMARY; … appendFileSync(NAME, …): the same runner file
    for m in re.finditer(r"\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*process\.env\.GITHUB_(STEP_SUMMARY|OUTPUT)\s*;", rest):
        rest = re.sub(r"\b(appendFileSync|appendFile)\s*\(\s*" + re.escape(m.group(1)) + r"\s*,",
                      f"\\1(process.env.GITHUB_{m.group(2)},", rest)
    rest = RUNNER_FILE_WRITE.sub("", rest)
    # an import that renames nothing is not a write; each use of the name is still read below
    rest = re.sub(r"""\bimport\s*\{([^{}]{0,2000})\}\s*from\s*['"](?:node:)?fs(?:/promises)?['"]|\b(?:const|let|var)\s*\{([^{}]{0,2000})\}\s*=\s*require\s*\(\s*['"](?:node:)?fs(?:/promises)?['"]\s*\)""",
                  lambda m: m.group(0) if re.search(r"\bas\b|:", m.group(1) or m.group(2) or "") else "", rest)
    # fs under any name (const f = require('fs'); import * as f from 'node:fs') reached by a computed name
    for m in re.finditer(r"""\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"](?:node:)?fs(?:/promises)?['"]\s*\)"""
                         r"""|\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"](?:node:)?fs(?:/promises)?['"]""", rest):
        if re.search(r"(?<![\w$.])" + re.escape(m.group(1) or m.group(2)) + r"\s*\[", rest):
            rest += "\nfs['computed']"
    if lang == "node" and CODE_WRITE.search(rest) and rel not in CODE_WRITE_REVIEWED:
        ctx.writes.append((None, f"{where} ({lang} code that writes files)", "write"))
    if CODE_ENV.search(code) and rel not in CODE_ENV_REVIEWED:
        ctx.fail(where, "code writes or names $GITHUB_ENV/$GITHUB_PATH (or exportVariable/addPath), which the check does not read")
    if lang == "node":
        if re.search(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\brequire(?:\.resolve)?\s*\(\s*|^\s*import\s+)["'`](?:/|file:|~)""", code, re.M):
            ctx.fail(where, "node code loads a module by an absolute path, which the check does not read")
        if re.search(r"""\bnew\s+Worker\s*\(|\bworker_threads\b|\bprocess\.dlopen\b|\b_load\s*\(|\bnode:module\b|require\s*\(\s*['"`]module['"`]""", code) and not npm_tar:
            ctx.fail(where, "node code starts a worker, loads a native addon or calls the module loader, which the check does not follow")
        if not path and LOCAL_IMPORT.search(code):
            ctx.fail(where, "inline node code loads a relative path, which the check does not read")
    if lang == "node" and path:
        # node loads packages from node_modules and reads package.json ("type", "imports") in every folder
        # above the file: a write to one of them changes what this code runs
        d = os.path.dirname(rel)
        while True:
            for name in ("node_modules", "package.json"):
                ctx.runs.append((os.path.normpath(os.path.join(d, name)), where))
            if not d:
                break
            d = os.path.dirname(d)
        for m in LOCAL_IMPORT.finditer(code):
            target = os.path.normpath(os.path.join(os.path.dirname(path), m.group(1)))
            for cand in (target, target + ".js", target + ".mjs", target + ".cjs", os.path.join(target, "index.js")):
                if os.path.isfile(cand):
                    scan_file(ctx, cand, where, None, {}, "node")
                    break
            else:
                ctx.fail(where, f"node code imports {m.group(1)}, which is not a file in this repository")


def scan_file(ctx, path, where, cwd, env, runner, parse_=None, unreadable_=None, argv_write=None, argv_key=()):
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
        # run by its #! line python has no -I: it imports from the script's folder (.github#418)
        ctx.fail(rel, f"is run by its #! line ({first!r}), so python runs without -I; run it as python3 -I {rel}")
        return {}, False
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
        if interp == "sh":
            ctx.fail(rel, f"its #! line ({first!r}) names sh, which runs dash on ubuntu runners: dash reads shell text differently from bash (the check reads bash), so use bash")
            return {}, False
    key = (path, lang, cwd if lang in ("shell", "python") else None, tuple(sorted((str(k), str(v)) for k, v in env.items())) if lang == "shell" else (),
           argv_key if lang == "python" else (), ctx.in_action)  # in_action: $GITHUB_ACTION_PATH is a root only there
    if key in ctx.seen and lang != "python":  # python: each run's arguments place its writes
        return ctx.seen[key]
    ctx.seen[key] = ({}, False)
    if lang != "shell":
        scan_code(ctx, lang, text, rel, path, argv_write=argv_write if lang == "python" else None, cwd=cwd)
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


# files whose copies into a clone in the runner's temp dir were read by hand: each refuses a .git entry (and
# symlinks) in what it copies before it copies, so the copy cannot replace the clone's .git/config
FOLDER_WRITE_REVIEWED = {
    "scripts/pages-publish-production.sh",  # find "$SITE_DIST" -iname .git (and -type l) fails first; then cp -R
}
# NPM_CONFIG_USERCONFIG points npm at an npmrc, which can name programs (git=…): only where a person read every
# step that writes that file. self-test's npm-publish-ok writes it once, from fixed text (python3 -I - >"$NPMRC").
USERCONFIG_REVIEWED = {(".github/workflows/self-test.yml: job 'npm-publish-ok'", "${{ runner.temp }}/npm-publish.npmrc")}

# Remote actions that write nothing into the workspace (docs checked; .github#416). Unknown SHA-pinned
# remote actions count as a write of the whole workspace: the check does not read their code.
# azure/login writes Azure CLI state under AZURE_CONFIG_DIR (default ~/.azure), not the checkout.
# actions/setup-node and pnpm/action-setup install under the tool cache / runner temp.
# actions/upload-artifact reads the checkout and uploads; it does not write files there.
# actions/create-github-app-token only sets step outputs. actions/github-script is scanned as node.
ACTIONS_NO_WORKSPACE_WRITE = {
    "azure/login",
    "actions/setup-node",
    "actions/upload-artifact",
    "pnpm/action-setup",
    "actions/create-github-app-token",
    "actions/github-script",
}


def azure_folder_names(value):
    """The NAME in $RUNNER_TEMP/NAME (and the runner.temp / format equivalents) from an AZURE_CONFIG_DIR value."""
    names = set()
    s = str(value)
    for m in re.finditer(r"(?:\$\{\{\s*runner\.temp\s*\}\}|\$\{?RUNNER_TEMP\}?)/([\w.-]+)", s):
        names.add(m.group(1))
    for m in re.finditer(r"format\('\{0\}/([\w.-]+)',\s*runner\.temp\)", s):
        names.add(m.group(1))
    return names


def under_azure_folder(raw, names):
    """True when a write's literal path is the Azure CLI folder or a file under it."""
    if not names or not raw:
        return False
    alt = "|".join(re.escape(n) for n in sorted(names))
    return bool(re.search(
        rf"(?:\$\{{\{{\s*runner\.temp\s*\}}\}}|\$\{{?RUNNER_TEMP\}}?)/({alt})(?:/|$|\"|'|\}})",
        raw,
    ))


def note_azure_dir(ctx, value):
    ctx.azure_dirs |= azure_folder_names(value)


def env_checks(ctx, env, where):
    for k, v in env.items():
        if str(k) == "NPM_CONFIG_USERCONFIG" and any(where.startswith(j) and str(v) == val for j, val in USERCONFIG_REVIEWED):
            continue
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", str(k)):
            ctx.fail(where, f"env sets {k!r}, which is not a plain name (BASH_FUNC_name%% defines a function)")
            continue
        if str(k) == "GITHUB_ENV" and env_in_temp({k: v}):
            continue
        if str(k) == "AZURE_CONFIG_DIR" and AZ_DIR.fullmatch(str(v)) and ".." not in str(v).split("/"):
            note_azure_dir(ctx, v)
            continue
        if DANGER.match(str(k)) and (str(k), "" if v is None else str(v)) not in ENV_NEUTRAL:
            ctx.fail(where, f"env sets {k}, which changes what commands load or run")
        if re.fullmatch(r"GIT_CONFIG_KEY_\d+", str(k)):
            value = env.get("GIT_CONFIG_VALUE_" + str(k).rsplit("_", 1)[1])
            if "$" in str(v) or not git_setting_ok(str(v), None if value is None else str(value)):
                ctx.fail(where, f"env sets {k}={v}, a git setting that runs commands or the check cannot read")


def action_writes(ctx, uses, given, where):
    """Files a remote action may write into the workspace: download-artifact, cache, a checkout of another
    ref, or the whole workspace for an unknown remote action (.github#416)."""
    given = given if isinstance(given, dict) else {}
    name = uses.split("@", 1)[0].lower()

    def mark(value, what, kind="write"):
        value = str(value).strip()
        if ".." in re.split(r"[/\\]", value) and not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", value):
            ctx.fail(where, f"{what} writes {value}, a path with .. the check does not place")
            return
        if re.match(r"^\$\{\{\s*runner\.temp\s*\}\}(?:/|$)", value) or re.match(r"^/tmp(?:/|$)", value):
            return
        if value.startswith(("/", "~")):
            ctx.fail(where, f"{what} writes {value}, outside the workspace and the runner's temp dir")
            return
        if not value or value in (".", "./") or "${{" in value or "$" in value:
            ctx.writes.append((None if value not in ("", ".", "./") else ".", f"{where} ({what})", kind))
            return
        norm = os.path.normpath(value)
        if norm == ".github-workflows-src" or norm.startswith(".github-workflows-src/"):
            # strip_prefix reads runs under it as repo paths: compare the write the same way
            norm = os.path.normpath(norm[len(".github-workflows-src"):].lstrip("/") or ".")
            if norm == ".":
                ctx.writes.append((".", f"{where} ({what})", kind))
                return
        if norm == ".git" or norm.startswith((".git/", "../")) or norm == "..":
            ctx.fail(where, f"{what} writes {value}, into .git or above the workspace")
            return
        ctx.writes.append((norm, f"{where} ({what})", kind))

    if name in ("actions/download-artifact",):
        mark(given.get("path", "."), "download-artifact")
    elif name in ("actions/cache", "actions/cache/restore"):
        for p in str(given.get("path", "")).splitlines():
            if p.strip():
                mark(p, "cache")
    elif name == "actions/checkout":
        repo = str(given.get("repository", "")).strip()
        ref = str(given.get("ref", "")).strip()
        same = repo in ("", "${{ github.repository }}", "${{ job.workflow_repository }}") or re.fullmatch(r"singleton-sd/\.github", repo)
        # this repository's own commits: a literal SHA, github.sha/workflow_sha, or a SHA an earlier job of
        # the workflow computed (needs.*); a ref from inputs or the event (a fork's branch) counts as a write
        pinned = ref == "" or re.fullmatch(r"[0-9a-f]{40}|\$\{\{\s*(?:github\.(?:sha|job_workflow_sha|workflow_sha)|job\.workflow_sha|needs\.[\w-]+\.outputs\.[\w-]+)\s*\}\}", ref)
        if not (same and pinned):
            # git writes it (kind git): its own .git/config is not one a step wrote
            mark(given.get("path", "."), f"checkout of {repo or 'this repository'}@{ref or 'default'}", "git")
    elif name in ACTIONS_NO_WORKSPACE_WRITE:
        return
    elif name.startswith("singleton-sd/.github/actions/"):
        # OWN_ACTIONS_AT_TAG: scanned in this repo's tests before the tag moves
        return
    else:
        # unknown remote action: the check does not read its code (.github#416)
        ctx.writes.append((".", f"{where} (unknown remote action {name})", "write"))


def scan_steps(ctx, steps, env, where, cwd, depth=0, job_shell=""):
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
        if re.match(r"^pnpm/action-setup@", uses, re.I):
            tmp = "" if own.get("TMPDIR") is None else str(own.get("TMPDIR"))
            if tmp not in PNPM_TMPDIR_OK:
                ctx.fail(
                    swhere,
                    "pnpm/action-setup must set TMPDIR to "
                    f"{PNPM_SETUP_TMPDIR} so pnpm self-update does not read /tmp (.github#474)",
                )
        if uses.startswith("docker://"):
            ctx.fail(swhere, f"uses a container action ({uses}), which gets the OIDC request variables")
        elif uses and not uses.startswith("./"):
            own = re.fullmatch(r"singleton-sd/\.github/actions/([\w-]+)@v\d+", uses)
            if own and own.group(1) in OWN_ACTIONS_AT_TAG:
                pass  # scanned in an id-token job by this repo's tests before the tag moves
            elif not re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", uses):
                ctx.fail(swhere, f"uses {uses}, which is not pinned to a commit SHA")
            if re.match(r"^actions/github-script@", uses):
                script = str(given.get("script") or "")
                scan_code(ctx, "node", script, swhere, None, True)
                if LOCAL_LOAD.search(script):
                    ctx.fail(swhere, "github-script loads local code, which the check does not follow")
            action_writes(ctx, uses, given, swhere)
            if re.match(r"^actions/checkout@", uses):
                p = str((given if isinstance(given, dict) else {}).get("path") or ".")
                if "$" in p or ".." in p.split("/") or p.startswith("/"):
                    ctx.runs.append(("./*", swhere))
                else:
                    rel = os.path.normpath(p)
                    while True:
                        ctx.runs.append((os.path.normpath(os.path.join(rel, ".git/config")), swhere))
                        if rel in (".", ""):
                            break
                        rel = os.path.dirname(rel) or "."
        if step.get("shell") and not re.match(r"^(?:bash|sh)(?:\s|$)", str(step["shell"])):
            ctx.fail(swhere, f"shell {step['shell']!r} is not bash or sh, so the check cannot read its run:")
        elif step.get("shell") and not plain_shell(step["shell"]):
            ctx.fail(swhere, f"shell {step['shell']!r} passes options the check does not follow")
        step_shell = str(step.get("shell") or job_shell or "")
        if step_shell.split()[:1] == ["sh"] and step.get("run") is not None:
            ctx.fail(swhere, "runs its run: with shell sh, which runs dash on ubuntu runners: dash reads shell text differently from bash (the check reads bash), so use bash")
        if step.get("run") is not None and not isinstance(step["run"], (str, int, float)):
            ctx.fail(swhere, f"run is a {type(step['run']).__name__}, not a string, so the check cannot read it")
        elif step.get("run") is not None:
            # the runner pastes ${{ }} values into the text before the shell reads it: a value can close a
            # quote and add commands. Only paths the runner sets itself are read; pass anything else in env:
            for expr in re.findall(r"\$\{\{\s*(.*?)\s*\}\}", str(step["run"]), re.S):
                if expr not in ("github.workspace", "runner.temp"):
                    ctx.fail(swhere, f"pastes ${{{{ {expr} }}}} into its run: text; pass it in env: and use \"$NAME\"")
            ctx.in_action = depth > 0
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
            if os.path.realpath(os.path.dirname(action)) != os.path.join(os.path.realpath(ctx.root), m.group(1)):
                # the kernel follows a symlink before it applies .., so $GITHUB_ACTION_PATH/../.. is another folder
                ctx.fail(swhere, f"local action {uses} is a symlink, so the check cannot tell which files it runs")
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
    if run.endswith("/*"):  # every file under a folder (python's module folder)
        base = run[:-2]
        return base == "." or mark == base or mark.startswith(base + "/") or base.startswith(mark + "/")
    if mark.startswith(run + "/"):  # a write inside a folder that is read (node_modules)
        return True
    return run == mark or run.startswith(mark + "/") or mark.startswith(os.path.dirname(run) + "/") if os.path.dirname(run) else run == mark or run.startswith(mark + "/")


def scan_job(root, path, doc, name, job, findings):
    where = f"{os.path.relpath(path, root)}: job '{name}'"
    ctx = Ctx(root, findings)
    container = job.get("container")
    image = container.get("image") if isinstance(container, dict) else container
    if image and not DIGEST.search(str(image)):
        ctx.fail(where, f"container image {image!r} not pinned by @sha256 digest")
    if job.get("uses"):
        # a reusable workflow gets the job's id-token grant: local (scanned as its own file), pinned, or this
        # repo's own at a major tag (its workflows pass this check in its CI before a tag moves)
        uses = str(job["uses"])
        if not (uses.startswith("./") or re.fullmatch(r"[\w.-]+/[\w.-]+/[\w./-]+@[0-9a-f]{40}", uses)
                or re.fullmatch(r"singleton-sd/\.github/\.github/workflows/[\w.-]+\.ya?ml@v\d+", uses)):
            ctx.fail(where, f"calls {uses}, a reusable workflow not pinned to a full commit SHA")
        return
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
    shells = [str(((d or {}).get("run") or {}).get("shell") or "") for d in (doc.get("defaults"), job.get("defaults"))]
    scan_steps(ctx, job.get("steps"), env, where, cwd, job_shell=shells[1] or shells[0])
    for raw, wwhere, what in ctx.temp_writes:
        if under_azure_folder(raw, ctx.azure_dirs):
            ctx.fail(wwhere, f"writes {raw} ({what}) under AZURE_CONFIG_DIR in the runner's temp dir, which azure/login and az then load")
    for run, rwhere in dict.fromkeys(ctx.runs):
        for mark, wwhere, kind in ctx.writes:
            if kind == "git" and run.endswith(".git/config"):
                # git writes only index paths and refuses any with a .git part (verify_path): its writes cannot
                # be the .git/config of the folder it wrote or of one above it. A deeper one can be (an embedded
                # bare repository in a cloned tree), so that still conflicts.
                base = os.path.dirname(os.path.dirname(run)) or "."
                if mark is not None and (base == "." or mark == base or mark.startswith(base + "/")):
                    continue
            if conflicts(mark, run):
                ctx.fail(rwhere, f"runs or reads {run}, which this job may write ({wwhere})")
                break
    if ctx.mount and ctx.token:
        ctx.fail(where, f"mounts $RUNNER_TEMP into a container and reads the OIDC request token or the whole environment ({ctx.token[0]}), which a step could leave there")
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
                try:
                    scan_job(root, path, doc, name, job, findings)
                except RecursionError:
                    findings.append(f"{os.path.relpath(path, root)}: job '{name}': nests deeper than the check reads")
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
