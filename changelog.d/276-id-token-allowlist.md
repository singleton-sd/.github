- **id-token-jobs: an allowlist, read by a strict shell parser** (.github#276).
  `scripts/id-token-jobs.py` no longer models bash with regular expressions.
  In a job that holds `id-token: write` it reads every `run:`, called
  script, sourced file, here-doc, `$( )` and local composite with a strict
  parser, and fails what it cannot read exactly (backticks,
  `time`/`coproc`/`select`, unclosed quotes). Every command must then be on
  the allowlist: a builtin or data tool, a function the same text defines, or
  a literal repo path. Each data tool takes only the options listed for it,
  and a non-literal word passed to a tool with dangerous options must follow
  `--`. A variable, `$( )`, glob or `${{ }}` in command position fails, and
  `${{ }}` anywhere in `run:` fails except `github.workspace` and
  `runner.temp`. Also failing: `eval`, `exec CMD`, `xargs`, `sudo`, `su`, `chroot`,
  `flock`, `dash`/`zsh`/`ksh`, and any interpreter but `bash`/`sh` (a repo
  file, a quoted here-doc or `-c` with literal code), `node` and `python3`
  (a repo file, a quoted here-doc or literal `-e`/`-c` code). Writes are
  compared job-wide with no ordering: a repo file the job runs fails when
  any step may write it, its folder or the workspace. Download-artifact,
  cache and a checkout of another ref count as writes, and so does node or
  python code that writes files (unless reviewed; a here-doc that writes
  only to its own arguments is placed by those words). Paths are compared after
  symlinks are resolved, and node code also reads `node_modules` and
  `package.json` above it. A write the check cannot place, and writes to PATH folders, shell rc files or other absolute
  paths, fail. `$GITHUB_ENV` is read only as `echo "NAME=value" >>
  "$GITHUB_ENV"` with a value that does not expand; `printf`, `tee`, a variable holding the path, and
  `$GITHUB_PATH` fail. Loader names now include `HOME`, `XDG_*`, `TMPDIR`,
  `GH_CONFIG_DIR`, `OPENSSL_*`, `CURL_HOME` and most `npm_config_*`, and an
  `env:` key must be a plain name. Arithmetic (`(( ))`, `$(( ))`,
  `[[ -eq ]]`, `${a[i]}`, `${s:i}`, `a[i]=`) may only read names that hold
  numbers; `let`, `declare -i`, `$[ ]`, `${x@P}` and `${!x}` fail. Node and
  python code may start only `az`, `gh`, `git` or `tar`, never under a
  renamed binding (no `ctypes`, `posix_spawn`, workers, native addons or
  absolute or inline relative module paths); python's script or current
  folder counts as code it runs unless `-I`. `GIT_*` names other than a short
  safe list fail, and so do `AZURE_CONFIG_DIR` (except a literal folder in
  the runner's temp dir), the TLS trust names and the proxy names. A write
  through `..` from a temp path, a relative write after `cd` to a folder the
  check does not know, `find -exec … {}`, `tar` with several `-C`,
  `gh repo clone --` and action writes into `.git` or absolute paths fail.
  `scripts/azure-kv-read.sh` refuses every upper-case name DANGER refuses,
  and a test keeps the two lists in step.
  Node code may run only from a file in `NODE_REVIEWED`, read by hand and
  pinned by sha256 (a change fails until it is read again and re-pinned);
  inline node (`node -e`, a here-doc, github-script) fails. Python code is
  read as a syntax tree against an allowlist of modules, module attributes
  and builtins (no names starting with `_`, no `getattr`/`eval`/`exec`/
  `str.format`, no local imports, a module reached through another one,
  such as `glob.os`, is held to that module's list, and a module may not be
  used as a value or have its name rebound). Every `python3` run needs
  `-I`, so a python script run by its `#!` line fails. Python writes are
  read from the tree (`open` and its kin with a mode that is not a literal,
  spread arguments, pathlib, `os`, `shutil` and `urlretrieve`): a literal
  path or an argument of the run is placed, any other path fails; the
  environment is read only as `os.environ['NAME']`/`.get('NAME')`/
  `os.getenv('NAME')`. git, gh and `actions/checkout` read `.git/config`,
  so a write to the whole workspace, or a folder write into a clone in the
  runner's temp dir, fails with them; a relative path that leaves the
  workspace (`../../../.gitconfig`) fails. An upper-case name set in an
  id-token job must be outside every allowed tool's namespace (`TOOL_ENV`:
  `TAR_OPTIONS`, `NPM_CONFIG_*` including `USERCONFIG`, `AZURE_EXTENSION_*`,
  `LESSOPEN`, `*_OPTIONS`) unless `ENV_REVIEWED` lists it, and
  `azure-kv-read.sh` refuses the same names. fs write functions
  count as writes wherever they are named. curl and git take only the
  options the check lists for them (git per subcommand), by exact name, so
  an abbreviation or a glued short value fails. `sh` fails outright
  (`shell: sh`, `sh -c`, `sh FILE`, `#!/bin/sh`): it is dash, which reads
  shell differently from bash. `set -k`, `-o keyword`, `set -o posix` and
  `bash --posix` (also in `shell:` and `#!`), `unset PATH`/`HOME`,
  `export -n`/`declare +x`/`local` of them, any change to `IFS` other than
  as a prefix on `read`/`mapfile` (also through `${IFS=…}` or arithmetic),
  `POSIXLY_CORRECT`, `shopt` options outside a short list, and a function
  named like a command fail. So do `BASH_CMDS`,
  `BASH_ALIASES` and `shopt -s expand_aliases`, `az bicep`, Bicep template
  deploys and `az aks install-cli`, and a write to the `.npmrc`, package or
  lock file `npm ci --prefix` reads. A step's `env: GITHUB_ENV` no longer
  makes `"$GITHUB_ENV"` writes private. `scripts/app-config-list.sh` turns
  off dynamic extension install with `AZURE_EXTENSION_USE_DYNAMIC_INSTALL=no`
  for its own az calls instead of saving it with `az config set`. A job that mounts `$RUNNER_TEMP` into a container may
  not read the OIDC request token or dump the environment. A reusable
  workflow called with job-level `uses:` must be local, SHA-pinned, or one of
  this repo's at `@vN`; this repo's actions at `@vN` are allowed only for
  `azure-oidc-login`, `app-config-read`, `release-app-token` and
  `npm-publish`, which the tests scan in an id-token job. Now
  refused: `sed` scripts other than stream edits
  (`e`, `w`, `r` and non-literal scripts), `awk -f` and `@load`, `git`
  settings outside a list of safe keys, `--upload-pack`/`--receive-pack`/
  `--template`/`--output`/`--ext-diff`, `git grep -O`, `git rebase -x`,
  `git config -f`, `git -C` outside the workspace, `git
  worktree`/`submodule`, `curl -K` and `-w %output{}` or `-w @file`, docker global options, `az config set` other than turning
  dynamic install off, unpinned remote actions (40-hex SHA only), node/python
  code that builds code (`eval`, `Function`, `vm`, `exec`, `compile`), runs a
  string through a shell (`execSync`, `os.system`, `getoutput`), loads a
  module named at run time or edits `sys.path`, starts a process with a
  non-literal command (`scripts/lib-release.mjs` is
  reviewed), or reads an env name built at run time. This repo's
  `pages-deploy-app.yml` now runs wrangler by its literal path, `scripts/azure-kv-read.sh` refuses loader names, and
  `scripts/app-config-list.sh` turns dynamic extension install off.
  Callers put `--` before non-literal `git`, `gh`, `cp` and `grep`
  arguments, `openssl dgst` reads the tarball on stdin, and the self-test
  npm fixture steps write through shell redirects instead of python file
  writes. Tests in `scripts/id-token-jobs.test.sh`: one per hole listed on
  #276 and #262, and one per hole the two reviews reproduced.
