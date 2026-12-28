# Changelog

Hand-maintained. The `self-release` job does not rewrite or commit this file.

## Unreleased

- **pages-build-app: the token fetch sees only the lockfile** (.github#282).
  "Fetch dependencies" no longer runs `pnpm install --ignore-scripts` in the
  caller's checkout, which still loaded `.pnpmfile.cjs` hooks with the
  package token set. It copies the lockfile pnpm would use into an empty
  folder with its own `.npmrc` (the token goes to `npm.pkg.github.com`
  only) and runs `pnpm fetch --ignore-scripts --ignore-pnpmfile`. The
  install then runs offline from that store without the token, so hooks and
  install scripts run there. setup-pnpm-node's cache is off in this job
  (its `pnpm store path` loads `.pnpmfile.cjs` before the fetch), and
  setup-pnpm-node's `pnpm --version` now runs in `RUNNER_TEMP`, outside the
  checkout, because pnpm loads `.pnpmfile.cjs` for that too. Until the fetch
  is done, the build job's checkout is sparse: only `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `package.json`, `.npmrc` and `.nvmrc` files, read as
  data. The full checkout comes after the fetch, so no caller file exists
  while setup probes tools or the token is set. **Breaking for a caller
  whose `working_directory` goes through a symlinked folder:** that's now
  refused with a clear error, and so is a symlinked lockfile, workspace,
  `package.json`, `.npmrc` or `.nvmrc` on its walk. As belt-and-braces, nothing before the fetch runs a checkout file
  either:
  - setup-pnpm-node's guard runs `python3 -I`, so a checkout `json.py` isn't
    imported;
  - its setup-node steps set `YARN_IGNORE_PATH=1`, because setup-node runs
    `yarn --version` in the checkout and yarn 1 would run a `.yarnrc`
    `yarn-path`;
  - the build job's App Configuration and wrangler steps run in
    `RUNNER_TEMP`.

  self-test's `setup-pnpm-node-cache-false` job plants marker
  `.pnpmfile.cjs`, `.yarnrc`, `.yarnrc.yml` and `json.py` files to check it.
  The fetch
  uses pnpm's default store, which persists on self-hosted runners;
  GitHub-hosted (public repo) builds lose the setup-node store cache.
  Later steps get the store through `npm_config_store_dir`. A project with
  a `.pnpmfile.cjs` keeps working, and so do `pnpm patch` patches (the
  fetch's lockfile copy leaves out `patchedDependencies`; the offline
  install applies them). A project `.npmrc` that names another
  registry, scope or store, a `supportedArchitectures`, `configDependencies`
  or `storeDir` setting, or a local `file:` or directory dependency now
  fails up front with a clear error.
  Other token installs
  (`app-verify.yml`, `lib-publish.yml`, `autofix.yml`) run the caller's
  install with the job's read token by design and are unchanged. Tests in
  `scripts/pages-build-app-fetch.test.sh`, and the self-test fixture's
  `.pnpmfile.cjs` fails if it sees the token.

- **pages-build-app: default-branch note and summary test** (.github#241).
  `docs/pages.md` now limits "reads the store but cannot deploy" to callers
  that pass `app_config: true` on every run, and names the apps made from
  `react-app-template` as the callers. `scripts/pages-build-app-pr-login.test.mjs`
  checks `APP_CONFIG_READ` against `APP_CONFIG_ENABLED` in every scenario,
  so a constant `APP_CONFIG_READ` fails; the separate events loop is gone.

- **No deployed pull request previews; visual checks for app frontends**
  (.github#277). The `pages-preview.yml` org starter is removed: it deployed
  each pull request with the release App key. The new `pages-visual.yml`
  starter calls `pages-visual.yml` and `pages-visual-images.yml` for
  Playwright checks and desktop and mobile screenshots on the pull request.
  `pages-visual.yml` gains `build_script` (default `build`, so marketing
  callers are unchanged) and `dependency_store`. The new reusable
  `pages-visual-deps.yml` is for app frontends with private packages. It
  fetches them with the run's `GITHUB_TOKEN` (`packages: read`, which the
  caller grants) in its own job, which runs no pull request code (only the
  lockfile, in an empty folder, with an `.npmrc` that sends the token to
  npm.pkg.github.com only). It uploads the pnpm store, and `pages-visual.yml`
  installs offline from it, so the job that runs pull request code holds no
  token. No secret, so Dependabot pull requests work. A fork's pull request
  skips the fetch (#61), a public repository refuses `@singleton-sd`
  packages (its artifacts are public), the pull request's `packageManager`
  must be a plain `pnpm@X.Y.Z` at 10.0.0 or later, and the store goes through the artifact as a
  tar so executable bits survive.
  `preview_url` and the `@v1` preview inputs (`mode: preview`,
  `preview_base_path`) are marked retired. They still work on `@v1`:
  leasemate-marketing moves off them in .github#301, and the next major
  removes them (.github#283). The visual comment heading is now "Visual
  review". docs/pages.md and the README drop the preview deploy
  instructions and point the production credential question at
  singleton-sd/engineering#577. Tests in `scripts/pages-visual-inputs.test.sh`
  and the `pages-visual-app-*` self-test jobs.

- **lib-publish: the Storybook deploys through `pages-deploy-app.yml`**
  (.github#173). `storybook-deploy` is now a nested call to
  `pages-deploy-app.yml`, the one job allowed to run wrangler with the
  Cloudflare Pages token (rules/ci.md, engineering#462); no job in
  `lib-publish.yml` runs wrangler or reads the token. It logs in as
  `ssd-gha-pages-deploy-prod`: `storybook_azure_client_id` now defaults to
  it, and the `vars.AZURE_RELEASE_CLIENT_ID` and `vars.AZURE_TENANT_ID`
  fallbacks are gone. The other `storybook_*` inputs and the `storybook_url`
  output are unchanged; no caller has the deploy on, so no caller changes.
  A dry run calls it with `dry_run: true` in its own concurrency group; a live deploy runs only on `push` or `workflow_dispatch` from the
  default branch, and `storybook-build` fails any other live event, or a
  default branch name `pages-deploy-app.yml` would refuse, loudly before the
  deploy (the packages are already published). `pages-deploy-app.yml` gains
  optional `newest_release_tag`, `tag_prefix` and `commit_hash` inputs (the
  newest-release check now runs there, before wrangler or any token, and is
  skipped on a dry run) and a `url` output; its deploy concurrency group now
  ends in `-dry-run-<run id>` or `-live`. `check-release-app-token-policy.sh` now
  requires `storybook-deploy` to be exactly that call, with exactly the
  pinned `needs`, `if`, `concurrency` and `with:` (no secrets, no steps, no
  functions).
  Tests in `scripts/lib-publish-jobs.test.mjs`,
  `scripts/check-release-app-token-policy.test.sh` and the
  `lib-publish-storybook-dry-run-check` self-test job.

- **commitlint: a one-commit PR's header must leave room for ` (#N)`**
  (.github#257). A squash merge lands a one-commit PR under its commit
  header plus ` (#N)`, and the push lint on main holds that to 100
  characters. The commit lint allowed 100 before the suffix, so a header of
  96–100 characters passed every PR check and then failed on main. A new
  "Check one-commit squash header" step, on PRs with exactly one commit,
  fails when the header plus ` (#N)` would pass 100 (UTF-16 units, as
  commitlint counts). A message the shared config ignores as it lands
  (`fixup!`, `Merge …`) is skipped, because main skips it too. Git's
  revert forms (`Revert "…"` plus `This reverts commit <sha>.`, or a
  merge revert's `…, reversing changes made to <sha>.`) are skipped
  as well, with a note to land them with a merge commit or a rebase: their
  length never matters there, and a squashed revert fails on main anyway
  (.github#259; #314 adds a PR-time error for that);
  the step asks commitlint's own `isIgnored`, so `@commitlint/load` and
  `@commitlint/is-ignored` (21.3.0, already in the lockfile) are now direct
  dependencies of release/commitlint. Multi-commit PRs are unchanged (the
  title check, #252). **Caller impact:** a one-commit PR with a 96–100 character header
  now fails; shorten the header. Like the title check (#252), this assumes
  squash merges with `COMMIT_OR_PR_TITLE` (as leasemate-assets has),
  because nothing at PR time says which merge button will be used. A PR
  landed with a merge commit or a rebase keeps its header unchanged (the
  push lint allows 100), so for it the check is stricter than needed: this
  repo, which lands PRs with merge commits, is one. There is no opt-out
  input yet (.github#315).
  `scripts/commitlint-pr-title.test.sh` runs the step on a temp repo.

- **check-node-setup: no warning when the followed path may not be the
  script that runs** (.github#189). The script follower no longer follows
  a sibling path after a `cd`/`pushd`, unless it was made absolute with
  `$(cd … && pwd)`, `$0` forms in a script sourced from a workflow step
  (or from a script that changes directory; a script sourced from one run
  with `bash`/`sh` keeps its caller's `$0`, so it is still followed),
  `BASH_SOURCE` and `source` under `sh` (including a `#!/bin/sh` script
  run as `./PATH`), a relative `.github-workflows-src/scripts/X.sh` after
  a `cd` or under a `working-directory` (step, job or workflow
  `defaults.run`), or any script in a step whose `shell:` is not bash or
  sh (or with no `shell:` on a Windows runner, where pwsh is the default,
  or in a job `container:`, which may have no bash),
  even a `bash PATH` line, since that shell may expand or resolve its path
  differently. `shell: /usr/bin/env bash {0}` counts as bash, and a
  `./PATH` script with no `#!` line is read under the step's shell. A
  `runs-on` it cannot resolve (an input, a `vars` value, `fromJSON`, a
  runner group, an expression matrix) is read as Linux, so a Windows runner
  picked that way is still followed as bash (a known gap, listed in the
  script's header). `>|` is no
  longer read as a pipe. Direct hits are unchanged.

- **Thrown errors and the storybook `TAG_PREFIX` are encoded or checked**
  (.github#261). `assets-publish.mjs` prints every thrown error, not only a
  `PublishError`, as one encoded `::error::` line. `check-caller-contract.mjs`
  and `lint-contract.mjs` get a top-level catch that does the same, so
  Node's raw report (message and stack, which can hold a caller's path)
  is not printed. `lib-publish-storybook-latest.mjs` checks `TAG_PREFIX`
  with lib-release's `checkTagPrefix` before it reads any tag, so a prefix
  with a newline cannot let `TAG` reach `GITHUB_OUTPUT`. `printable()` in
  `workflow-command.mjs` also writes the legacy `##[` command form as
  `#\u0023[` (.github#299), since the runner reads `##[name]data` anywhere
  in a line. `runnerCommands()` there
  reads a log as the runner does (both forms, stop-commands) for the
  tests, replacing three copies of a parser that saw only `::`.

- **commitlint: commit messages and the PR title are printed with workflow
  commands stopped** (.github#256). `commitlint --verbose` echoes every
  commit message, body included, so a body line such as
  `::stop-commands::x` or `::add-mask::x` (also after a lone CR) ran as a
  workflow command. The title step's `> ` prefix did not help either: the
  runner reads the legacy `##[cmd]` form anywhere in a line. Both steps now
  wrap commitlint in `::stop-commands::<random token>` … `::<token>::` and
  print one `::error::` after it when the lint fails.
  `scripts/commitlint-pr-title.test.sh` runs both steps on such input and
  reads the log as the runner does, `##[cmd]` included.

- **commitlint: a `Revert …` commit must be in the form the release
  analyzer cancels** (.github#259). The shared commit config turns off
  commitlint's default ignores and keeps them all except `Revert …`, which
  passed every revert unchecked. A `Revert …` commit passes only in git's
  own form: header `Revert "<header>"` ending at the quote, and
  `This reverts commit <full 40-character sha>.`. That is the only form
  `release-version.yml` matches against the reverted commit: an unreleased
  commit and its revert both drop out (nothing is released), and a revert
  of a released commit releases a patch. A short SHA, a squash's ` (#N)`
  after the quote, text before the SHA line, a removed line, a hand-written
  `revert crash fix` or a `revert(scope):`/`revert!:` commit with a SHA line
  fails with a `revert-released` message that says why and links
  docs/release.md's back-out section. A revert of a merge commit passes
  with a `revert-merge` warning (Pato, 27 Dec 2026), and a typed
  `revert: …` commit with a SHA line passes with a `revert-typed` warning.
  `type-empty`/`subject-empty`/`header-max-length` become
  `type-required`/`subject-required`/`header-length`, with the same
  messages, so the merge revert (whose header can be over 100 characters)
  can pass. The version ignore
  takes only skip-ci tags, as commitlint's default does. The title config
  ignores nothing and turns `revert-released` off. Callers that copy
  `commitlint.config.mjs` for husky get the same check.

- **release-version: first-release link; backing out a `feat!`**
  (.github#268). The first release of a repository with no tags no longer
  links its notes and CHANGELOG heading to `compare/v0.0.0...v0.1.0` (that
  tag never exists); it links to `commits/<tag>`. docs/release.md gets a
  "Backing out a breaking change" section: the revert must match the
  breaking commit on header (`Revert "<header>"`) and SHA
  (`This reverts commit <sha>.`), so use `git revert` with git's message and
  land it by rebase or merge commit (a squash title's ` (#N)` breaks the
  match), or releases stay blocked with `EMAJORNOTFORCED`. It covers the
  Revert button on a merge-committed pull request, finding all three
  breaking forms, and a revert after a tagged major (a patch). Tests in
  `release/semantic/test/release.test.mjs`.

- **Asset packages: npmjs for public repos only, GitHub Packages opt-in**
  (.github#270; Pato, 27 Dec 2026). `assets-publish.yml`'s `npm` job now
  runs only when the event says the repo is public, never by an input, and
  always on `ubuntu-latest` (npm Trusted Publishing supports cloud-hosted
  runners only). New `assets-publish-github-packages.yml` builds the release
  tag in its own run and publishes the tarball to GitHub Packages with
  `GITHUB_TOKEN` (`packages: write`, no `id-token`): idempotent on
  integrity, `backport` for older versions, refuses anything but
  release-version's tag on the default branch, and for a public repo
  refuses a tarball that differs from npmjs's. A separate workflow keeps
  `@v1` callers that grant only `id-token: write` starting. Callers opt in
  with the job in docs/assets.md.

- **docs/assets.md: three more one-time setup steps** (.github#267). The
  npm Trusted Publisher must allow `npm publish` (configurations made after
  3 Sep 2026 allow only `npm stage publish`) and must publish within 2 days
  or expire; the release app's federated credential uses the immutable
  subject (`repo:<owner>@<owner id>/<repo>@<repo id>:...`); and a custom
  domain goes on GitHub Pages before its DNS record. Docs only.

- **docs/assets.md: a planning milestone stays out of the release queue**
  (.github#219). The documented asset caller's workflow-level
  `concurrency` group is now `release-noop-<run_id>` for a closed milestone
  whose title does not start with `v<digit>`, and
  `release-version-<ref>` for everything else. Such a milestone releases
  nothing, so it can no longer cancel a waiting push run or be cancelled by
  one. docs/release.md now tells every `source_sha` caller to copy that
  group expression. Callers copy the new group to pick it up; nothing
  changes in the shared workflows. A title with a leading space stays in
  the queue; other leading whitespace (a tab) can't be tested in an
  expression, so release titles start with `v<digit>`.

- **`lib-publish.yml`: the tag job's push token stays off the git command
  line and out of `.git/config`** (.github#177). The `tag` job's "Configure
  git identity and App HTTPS auth" step ran `git config --local
  http.https://github.com/.extraheader "AUTHORIZATION: basic …"`, so the
  header was on that command's argv and in the workspace's `.git/config`
  until the cleanup step. It now only sets the git identity ("Configure git
  identity"); "Commit, tag and push" passes the App token as
  `GIT_AUTH_TOKEN` and sources `scripts/git-auth-include.sh`, as
  `release-version.yml` and `assets-publish.yml` already do. The include is
  appended after the step's `core.hooksPath`/`core.fsmonitor` entries. The
  policy check in `scripts/git-auth-include.test.sh` drops its exemption
  for the old line and now also checks this step. "Forget App git
  credentials" stays, for a header an older run left in a reused workspace.

- **assets-publish: unexpected npm-backport-tag.sh output fails the npm
  publish** (.github#250). Exit 0 from `scripts/npm-backport-tag.sh` with
  output other than `backport` or nothing now fails the step with an
  `::error::` and publishes nothing, instead of publishing with no `--tag`
  (which would make that version `latest`). Hardening only: the script
  prints nothing else today.

- **release-version: `working_directory` is normalised** (.github#245).
  `packages//web`, `packages/./web` and `./packages/web/` now all mean
  `packages/web` in the semantic-release config, the push job's `verify`
  and the `source_sha` gate, so a caller's own release commit is no longer
  refused because git prints the path in its normal form. New
  `normalizeWorkingDirectory()` in `scripts/release-version-push.mjs`;
  absolute paths and `..` are still refused. No caller sets the input today.

- **release-version: the committer identity is pinned by a test**
  (.github#244). A new test in `scripts/release-version-push.test.mjs`
  fails when the `GIT_COMMITTER_EMAIL` that `release-version.yml` exports
  for semantic-release differs from `RELEASE_COMMITTER_EMAIL`, the address
  the `source_sha` gate checks. The `source_sha` input description now says
  what docs/release.md says: only this package's own App-committed release
  commits (this `tag_prefix`, this `working_directory`) keep a moved tip
  releasable. The gate fixtures in `release/semantic/test/release.test.mjs`
  set author and committer through the environment, so the suite passes
  with `GIT_COMMITTER_EMAIL` exported. No behaviour change.

- **docs/assets.md: commitlint has a workflow file of its own** (.github#254).
  The asset repo shape lists `.github/workflows/commitlint.yml`, which calls
  `commitlint.yml` on `pull_request` with `edited` in its types, so a retitle
  re-runs the title check; `ci.yml` keeps the build. The caller changes are
  in kit-ui, leasemate-assets, poc-inkads-assets and assets-template.

- **release-app-token reads its settings from App Configuration**
  (.github#275, hard cut). On the OIDC path, after `azure/login` and before
  the Key Vault read, the action reads `platform:GHA_RELEASE_APP_ID` and
  `platform:GHA_RELEASE_KEY_VAULT_NAME` (unlabeled) from
  `https://ssd-global-appcs-runtime-prod-ae.azconfig.io` and checks both;
  a missing or bad value fails the run, naming the key and the rule. The
  client and tenant IDs are built in (a non-empty input wins). `app-id` and
  `key-vault-name` are deprecated and ignored with a warning; the
  repo-secret path for direct callers (`private-key` with `app-id`, no Azure
  input) is unchanged. `release-version.yml`, `lib-publish.yml`,
  `assets-publish.yml`, `pages-deploy-production.yml` and `self-release.yml`
  pass no release variable and no `private-key` any more, and
  `check-release-app-token-policy.sh` refuses them. A releasing repository
  now needs only its federated credential, except that `pages-deploy.yml`
  still mints with `vars.RELEASE_APP_ID` and its repository secret in
  either mode (production and preview); `lib-publish.yml`'s Storybook
  deploy reads no variable since .github#173. Needs the role
  and keys from engineering#578 before it ships.

- **assets-publish: the npm job runs in the `npm` GitHub environment**
  (singleton-sd/engineering#571). The `npm` job of `assets-publish.yml` now
  has `environment: npm`; `build` and `pages` have none, so the `pages`
  job's OIDC subject is unchanged. Each caller repo creates an `npm`
  environment limited to `main` before its first release on this version
  (GitHub otherwise creates it on first use with no branch limit). Only
  after its releases run this version does it set the npm Trusted
  Publisher's environment name to `npm` (set earlier, npm refuses the
  publish; a new repo that starts on this version can set it straight
  away); see singleton-sd/engineering#571 for the per-repo setting and
  [docs/assets.md](docs/assets.md#one-time-setup-per-repo). Test in
  `scripts/assets-publish.test.mjs`.

- **id-token-jobs: more command positions and job-wide symlinks**
  (.github#265). Command position now follows `sudo`/`env` with options
  (`sudo -E`, `sudo -u root`, `env -i`), `command`, `nice`, `stdbuf`,
  `xargs` (also `-I {}`), `find -exec` and `case` arms (one-line, `(a)`,
  `a | b`, after `;;`). A `$RUNNER_TEMP` mount fails when any step, script or
  code the check reads makes a symlink (a called script, `python3 -c`,
  `node -e`, `cp -s`). A whole-line `echo "NAME=value" >> "$GITHUB_ENV"`
  gives later steps `NAME`, so `"$NAME"` as a command and
  `NODE_OPTIONS=--require` are read; `PATH`, `BASH_ENV`, `LD_*` and other
  loader names fail, as does any other shell write to `$GITHUB_ENV` or
  `$GITHUB_PATH` and github-script's `core.exportVariable`/`addPath` (a write
  from node or python code is not read yet: .github#271). A quoted `"$VAR"`
  as a command fails unless it has a value the check reads, written once in
  the job (not twice, not by a called file, not before node or python code
  that names `$GITHUB_ENV`). `command -v NAME` is a lookup, not a run. `echo … | bash` and a
  backslash-escaped `\npx` fail. `cp -a`, `cp -r`, `rsync -a` and `mv`
  count as making a symlink unless they copy a literal repo path holding none. `deno` in any form, `env -S`,
  `@actions/exec` loaded or called with a non-literal command, JS code
  spawning perl, ruby, php or pwsh, and `npm:`/`jsr:`/URL imports fail.
  Cases in `scripts/id-token-jobs.test.sh`.
- **Add `pages-visual-images.yml`** (.github#273): the desktop and mobile
  screenshots of each changed page in one pull request comment, from the
  report of `pages-visual.yml`. The images are stored on
  `refs/visual/<report_name>/pr-<number>`, not on a branch; that ref goes when
  the pull request closes (not when it has a merge conflict: `docs/pages.md`
  has the command). A separate workflow, because it needs
  `contents: write`; `pages-visual.yml` and its callers do not change.

- **id-token-jobs: indirect forms** (.github#224). `scripts/id-token-jobs.py`
  now reads each call to a local composite action with that call's `with:`
  values (or the input defaults) in place of `${{ inputs.X }}`, and reads a
  shell file again for each `env:` it runs with. `eval` and `sh -c` read what
  an `env:` value holds, quoted or not, also with options or `--` before the
  string, and fail on a `$VAR`, `$(` or backtick in what they evaluate. A
  `$VAR`, `${VAR:-}`, `$(` or backtick as the command word, and a `${{ }}` in
  command position, fail too. Any path in command position (`./x`,
  `dir/file`, `/tmp/x`, `~/x`, `$VAR/x`, also after `elif`, `time -p` and
  `timeout -k`, or an interpreter called by its absolute path) must resolve
  to a file here, from the directory a `cd` before it left (a `cd` inside a
  block, `( )` or `if`, to a variable or `~`, `popd`, or a sourced file
  that changes directory leaves none). A path the job writes (`>`,
  `curl -o`, `tee`, `cp`, in any step) and then runs fails, and so does a
  repo path run after `sed -i`, `patch`, `git apply`/`checkout`, `tar x`,
  `unzip`, `curl -O`, `git switch` or `gh pr checkout`; perl, ruby, php,
  pwsh, java, bun, `nodejs` and `pythonX.Y` fail; a quoted literal path as
  the command is resolved and an escaped one fails; only `/bin`, `/usr/bin`, `/usr/local/bin` tools and
  `<dir>/node_modules/.bin/<name>` after `npm ci --prefix <dir>` are exempt. Files are read as the command
  that runs them reads them (`bash x` as shell, `node`/`tsx`/`ts-node x` as
  node, a direct run by the interpreter its `#!` names after `env -S`);
  `deno` fails in any form. A `#!` naming another interpreter (`npx`, bun, deno,
  ruby, ...) or one outside `/bin` and `/usr/bin`, loading code
  (`--require`), passing `--rcfile` or setting a variable fails. A `run:` that is not a string,
  and `"${cmd[@]}"` unless `cmd` is only ever set to a one-line literal array, fail; `.ts`/`.mts`/`.cts`
  are node code. `getExecOutput`, `execa`, `fork`, `execaNode` and execa
  templates join the JS exec checks, and a `$RUNNER_TEMP` mount fails in a
  step that runs `ln -s` or `ln --symbolic`. Comment lines never continue
  with a backslash. `eval "\$CMD"` and a bare `eval ./x` / `bash -c ./x`
  are read. Here-doc bodies (unless piped to a shell or interpreter) and
  multi-line arrays are data. Quotes, comments, `$( )` and here-doc
  bodies are tracked as bash does; a write or unpack counts for what runs
  after it (and for all of a loop; a run in a function body or in code
  run through `sh -c`/`eval`/`$VAR` sees every write in the text). A quoted or partly quoted command path is read
  or fails; perl, ruby, php, pwsh, java, bun, nodejs and pythonX.Y fail;
  wrappers and tools named by `/usr/bin` path, `git -C`, and `sed … -i`
  are seen. Not modelled yet: options
  after `sudo`/`env`, `command`, `nice`, `xargs`, `find -exec`, and symlinks
  made by a called script (.github#265). Cases in
  `scripts/id-token-jobs.test.sh`.

- **Encode inputs in workflow commands printed by `scripts/*.mjs`**
  (.github#246, .github#247, .github#251, .github#264). `::error::`, `::warning::` and
  `::notice::` lines from the Node scripts now encode `%` as `%25`, CR as
  `%0D` and LF as `%0A` wherever they quote a caller input, env value, file
  or API text, as the shell scripts and inline steps do since .github#197 and
  .github#243. One shared module, `scripts/workflow-command.mjs`, holds
  `escapeData` (plus `escapeProperty` for `file=`) and `printable()`, which
  moves there from `release-version-push.mjs`. Covered: the error handlers
  of `autofix-plan.mjs` (and its skip notice; a `CI_WORKFLOW_PATH` with a CR
  or LF now fails before anything reaches `GITHUB_OUTPUT`, .github#264), `autofix-patch-check.mjs`, `assets-publish.mjs`,
  `pages-deploy-app-plan.mjs`, `lib-release.mjs`,
  `lib-publish-storybook-latest.mjs`, `pages-visual.mjs`,
  `release-version-push.mjs` (the release commit message, .github#247) and
  `release/semantic`'s `classify.mjs` and `run.mjs`; the findings of
  `check-runner-policy.mjs`, `check-caller-contract.mjs`, `lint-contract.mjs`,
  `check-node-setup.mjs` and `app-config-apply.mjs`; and the `lib-release.mjs`
  dry_run lookup warning. Plain log lines next to these that print the same
  values go through `printable()`: the copy that `check-caller-contract.mjs`
  and `lint-contract.mjs` print after each annotation, the `lib-release.mjs`
  plan lines with package names, the `OK` lines of `check-runner-policy.mjs`,
  the `FAIL` lines of `check-node-setup.mjs`, the verdict, wait and label
  lines of `pages-visual.mjs`, the `OK` line of
  `lib-publish-storybook-latest.mjs`, the `run.mjs` line that quotes a
  milestone title and the `app-config-apply.mjs` audit lines (a multi-line
  value now shows `\u000a`; the golden files follow). Such a line never
  starts with an untrusted value: the `pages-visual.mjs` label and verdict
  lines now start with `Label` and `Verdict:`, and the `lib-release.mjs`
  registry lines with `Package`. Commit text that these scripts print whole
  now runs with workflow commands stopped (`::stop-commands::<random token>` before it,
  `::<token>::` after it, even on an error): `release/semantic/run.mjs`
  around `semanticRelease()`, whose commit-analyzer logs every commit
  message, and the release notes that `classify.mjs notes` echoes (helper
  `withCommandsStopped`). `run.mjs` sends semantic-release's stderr to
  stdout, so the runner sees it inside the guard. The `assets-publish.yml`
  npm job now prints npm's `npm view` error text inside its encoded
  `::error::` line, never as raw lines (.github#251). `scripts/workflow-command.test.mjs`,
  `release/semantic/test/workflow-command.test.mjs` and new cases in the
  `pages-visual`, `release-version-push` and `assets-publish` tests feed
  `x\r\n::stop-commands::y%` to each site. `self-ci.yml` now also runs
  `scripts/release-version-push.test.mjs`. Only log and annotation output
  changes.

- **id-token-jobs: four edge cases** (.github#226). `scripts/id-token-jobs.py`
  now reports an `env:` that is an expression (`env: ${{ fromJSON(inputs.env) }}`,
  at workflow, job or step level) as a finding instead of crashing with a
  traceback; accepts `shell: bash -e {0}` and `bash --noprofile --norc -eo
  pipefail {0}` (also in `defaults.run.shell`), which it used to read as a
  script path; no longer lets a backslash-escaped quote outside quotes
  (`echo It\'s done; npx --yes tool; echo 'x'`) hide the command after it;
  and refuses `docker-compose` and `buildah` like `podman`. Cases in
  `scripts/id-token-jobs.test.sh`.

- **commitlint: lint the pull request title too** (.github#192). On
  `pull_request` and `pull_request_target`, `commitlint.yml` now also lints
  the PR title with the shared rules in
  `release/commitlint/commitlint.config.mjs`, because a squash merge lands
  the PR on the default branch under its title and `release-version.yml`
  picks the release from it. `commitlint.title.config.mjs` turns off
  commitlint's default ignores (a `Merge branch …` or `fixup! …` title now
  fails; a one-commit `Revert "…"` PR is not linted, since its commit
  lands, not its title)
  and the 100-character header limit; the step applies that limit,
  less the ` (#N)` a squash merge adds and counted in UTF-16 units, only to PRs with more than one
  commit, since a one-commit PR lands under its commit header and Dependabot
  shortens that header but not its PR title. The title reaches the step through `env:` and
  commitlint on stdin; a title with a CR or LF fails, and values printed into
  workflow commands are encoded (`%`, CR, LF). `push`, `merge_group` and other
  events with no pull request skip the title check. PRs whose title is not
  `type(scope): summary` now fail `commitlint` until retitled; add `edited`
  to the caller's `pull_request` types so a retitle re-runs it
  ([docs/release.md](docs/release.md#commit-types)).
  `scripts/commitlint-pr-title.test.sh` runs the step with the real
  commitlint: `Update lockup` fails, `fix: update lockup` passes.

- **assets-publish npm: a `latest` that is not X.Y.Z publishes with a
  warning** (.github#230). When npm's `latest` dist-tag is a pre-release
  (`1.0.0-rc.1`) or otherwise not a plain X.Y.Z, the npm job no longer stops
  with no `::error::` (which blocked every later release until someone moved
  the dist-tag by hand). It publishes with no backport tag, as before
  .github#188, and prints a `::warning::` that names the old `latest` and the
  repair, `npm dist-tag add <package>@<version> latest`. Only exit 2 with
  the `latest-not-semver` marker from `scripts/npm-backport-tag.sh` means
  that; a version that is not X.Y.Z now exits 1 and still fails, as do any
  other script failure and registry errors other than E404 (no package yet).
  The script's stderr now encodes the values it quotes (`%`, CR, LF). The
  `latest` read now uses `npm view --prefer-online`, so a cached `latest`
  cannot hide a backport. `scripts/assets-publish.test.mjs` runs the
  publish step's script against a stub npm to pin each case.

- **Encode inputs in inline workflow error messages** (.github#207,
  .github#216). Inline steps now encode `%` as `%25`, CR as `%0D` and LF as
  `%0A` before they print a caller value into a workflow command, as
  `pages-build.yml` and `scripts/*.sh` do since .github#197, so a CR or LF in
  an input can no longer end the message and start another command such as
  `::stop-commands::`. Covered: `turnstile_policy` in
  `pages-build-app-config.yml`; `mode` and `preview_action` in
  `pages-deploy.yml`; `artifact_name` in `pages-deploy-production.yml`;
  `tag` and the two `fail()` helpers in `assets-publish.yml`; `dist_path` in
  `actions/assets-build` (the composite that `assets-publish.yml` and
  `assets-build.yml` run); `from` and `to` in `commitlint.yml`; and each
  `fix_commands` line in the `::group::` and `::notice::` lines of
  `autofix.yml`. `scripts/workflow-command-escape.test.sh` runs each of these
  steps with a CR, LF and `%` in the input. Only the error text changes.

- **self-test: keep the Verdaccio logs when it exits at startup**
  (.github#225). `npm-publish-ok` starts the Verdaccio container without
  `--rm`, so a container that exits at startup stays and the step's
  `docker logs` fallback prints why. The hosted runner discards it at job end.

- **release-version `source_sha` gate: App commits for this package only;
  NUL-separated paths** (.github#217, .github#232). When `main` moved after
  the build, the plan now counts a commit as a release commit only when its
  committer is `singleton-release[bot]@users.noreply.github.com` (the
  identity the plan job commits as), its tag has this run's `tag_prefix`,
  and it changes only the files the push job allows for this
  `working_directory`. A `chore(release)` message merged from a pull request
  (GitHub's committer) or another package's release in the same repository
  now counts as a moved tip: a push run releases nothing and the next run
  releases it; a milestone or `release_type` run fails as before. Both the
  plan's gate and the push job's `verify` read the release commit's files
  with `git diff-tree -z`, so a `working_directory` with `"`, `\`, a tab, a
  newline or another control character is read as is instead of quoted and
  refused; output that does not parse still fails closed. docs/release.md
  says so.

- **pages-build-app: review follow-ups to .github#234** (.github#238). The
  job summary's `App Configuration read` line now reports whether the
  `config` job succeeded (`needs.config.result`) instead of a fourth copy of
  its condition, and `scripts/pages-build-app-pr-login.test.mjs` checks that
  line and that the condition is written in exactly three places. In
  `docs/pages.md`, the `app_config` row says production deploys
  (`pages-deploy-app.yml`) run only on the same events, so a build with no
  store values never reaches production; the note under the first caller
  example lists only events that run on the default branch; and a new
  "Default branch other than `main`" note says that the `config` job follows
  the caller's default branch while production deploys stay on `main`, so
  callers must keep `main` as their default branch. No behaviour change for
  callers.

- **New `assets-build.yml`: the asset build check with `contents: read`
  only** (.github#195). It runs the `assets-publish.yml` build job alone
  (validate, test, build, pack, verify; nothing published) and outputs
  `version` and `source_sha`, with no job that asks for `id-token`, so fork
  and Dependabot pull requests no longer fail at startup. The build steps
  moved into the `actions/assets-build` composite, which both workflows run.
  docs/assets.md uses it for the pull request check and for the gated
  release caller's `build` job (which then needs `contents: read` only); the
  `assets-publish.yml` dry run still works. self-test calls it with
  `contents: read`.

- **pages-build-app: no App Configuration login on pull request events**
  (.github#234). The `config` job, the only job with `id-token: write`, now
  runs only for a `push` or `workflow_dispatch` on the caller's default
  branch, the condition the caller examples already use. A caller that
  passes `app_config: true` (the default) gets no OIDC login on any other
  run (`pull_request`, `pull_request_target`, `pull_request_review`,
  `issue_comment`, `workflow_run`, `schedule`, `merge_group`, or another
  branch) and builds with no store values, so no pull request run logs in,
  as `rules/ci.md` requires. The `build` job's condition for a skipped
  `config` job and its `APP_CONFIG_ENABLED` follow the same condition, so
  the build runs and expects no values. When the caller passed
  `app_config: true` and the read was skipped, the build prints a warning,
  and the job summary shows whether the store was read. So a build on a tag
  push (whose login failed before: no credential matches a tag subject) or on
  a `schedule` or `workflow_run` run of `main` now gets no store values. `self-test.yml` passes `app_config: true` on its pull
  requests, and `scripts/pages-build-app-pr-login.test.mjs` evaluates the
  workflow's conditions for each event. The `docs/pages.md` input table and
  the note under the first caller example say so. That note (changed in
  .github#212) no longer says a `pull_request_target` App Configuration login
  would fail: since .github#212 it said only the caller's `app_config`
  condition kept a `pull_request_target` or other default-branch run from
  logging in, and now the workflow keeps them out too (.github#235). A
  caller that relied on store values outside a default-branch push or
  dispatch loses them: in a repo made from `react-app-template`, its
  `pages.yml` builds same-repository pull request previews and branch dry
  runs with no store values (no such repo exists yet).

- **docs/pages.md: what a plain `main` subject matches** (.github#212). The
  Credential paragraph and the `pages-deploy-app.yml` header now say that a
  plain `main` subject on `ssd-gha-pages-deploy-prod` matches every job of a
  run on `main` in the caller repo, including jobs of reusable workflows it
  calls from any repository, that does not reference an `environment:` and
  may ask for an OIDC token: `push`, `workflow_dispatch` and every event
  GitHub runs on the default branch (for example `schedule`, `workflow_run`,
  `issue_comment`, `issues` or `repository_dispatch`), with
  `pull_request_target` (whose subject GitHub does not document) treated as
  matching too. `pull_request`, `merge_group` (the `gh-readonly-queue` ref),
  tag (`ref:refs/tags/...`) and `environment:NAME` subjects do not match
  (GitHub's default subject format; a custom template changes what matches).
  "Never `pull_request`" is about the credential subject, not about which
  code can reach the token: a `pull_request_target` job that checks out the
  pull request head and grants `id-token: write` would let pull request code
  reach it. Docs and a workflow comment only.

- **release-version `source_sha` gate: two edge cases** (.github#215). When
  `main` moved after the build, re-closing a milestone whose version is
  already tagged is a no-op (`released=false`), as it is when the tip has not
  moved, instead of failing the run; the title is parsed as `analyze.mjs`
  parses it, so a malformed `v<digit>` title still fails. A release commit
  under a working directory with non-ASCII characters (for example
  `packages/marqué`) is read with `core.quotePath=false` in both the plan's
  gate and the push job's `verify`, so it counts as a release commit and is
  pushed instead of being held back or refused.

- **docs/pages.md: App Configuration only on main in the caller examples**
  (.github#211). Both `pages-build-app.yml` caller examples (the
  `pages-build-app.yml` section and the `functions: true` section) now turn
  `app_config` on only for a `push` or `workflow_dispatch` on
  `refs/heads/main`, the same condition as the deploy job, instead of for
  every event but `pull_request`. Every other event, `merge_group` and
  feature-branch pushes included, builds with no store values, so a caller
  that copies an example no longer fails the `config` login on those runs.
  Docs only; no workflow change.

- **Org default PR template** (.github#193). New
  `.github/PULL_REQUEST_TEMPLATE.md` is the PR template for every
  singleton-sd repo that has no template of its own. It holds the body
  `rules/agent-pr-workflow.md` asks for (`Closes #`, `Agent id:`, Summary,
  Test plan, Automated checks, Self-review), the
  `<!-- session-attribution:v1 -->` Session Attribution block, copied
  exactly from the `session-attribution-and-rework` skill (ADR-035), and
  last a "Left out, deferred and risks" section, which
  `templates/00-baseline.mdc` asks every PR body to end with. GitHub
  fills it in only when a PR is opened in the web UI; a PR opened through
  the API or `gh` with a body (as agents do) gets nothing, so copy the
  file into the body. Approved by
  Pato as an org-wide file; `docs/proposing.md` lists it.

- **assets-publish: pages runs queue and the site root never rolls back**
  (.github#188). The `pages` job's `assets-pages-<repo>` group has
  `queue: max`, so a third back-to-back release no longer replaces the
  waiting second one (which lost its snapshot and archive). `sync-pages`
  adds an older version's snapshot but leaves the root alone when
  `releases/` already holds a higher version (a re-run after a newer
  release), with a notice. Likewise the `npm` job publishes a version
  older than npm's `latest` under the `backport` dist-tag
  (`scripts/npm-backport-tag.sh`), one publish per repository at a time
  (`assets-npm-<repo>` group, `queue: max`). docs/assets.md describes how to recover a
  partial release: re-run failed jobs while the artifact exists, otherwise
  cut a new release (`workflow_dispatch`; no republish input).

- **`self-test`: no code fetched at run time in jobs that hold
  `id-token: write`** (.github#209). `npm-publish-ok` needs `id-token:
  write` for the npm Trusted Publishing path, but it started its local
  registry with `npx --yes verdaccio@7.1.2`. That downloaded Verdaccio and
  its dependency tree, with no lockfile, into a job that could mint an OIDC
  token for this repo's `main` subject. Verdaccio now runs in the
  digest-pinned `verdaccio/verdaccio:7.1.2` container. `docker run` gives
  it no environment, so no OIDC request token or URL reaches it. `npm
  publish` may still send it a token for audience `npm:127.0.0.1`, which
  Azure does not accept. The fixture config now writes to the image's
  `/verdaccio/storage`. The new `scripts/id-token-jobs.py` (run by
  `scripts/id-token-jobs.test.sh` in `self-ci`) checks every job here that
  holds `id-token: write` (its own grant, the workflow's, or a reusable
  workflow's inherited one), its local composite actions (nested ones too),
  the in-repo scripts they run (`bash|sh|source|.`, `node|python`, `./x.sh`)
  from the step's or the job's working directory, inline code (`sh -c`,
  `eval`, `python -c`, `node -e|-p`, heredocs) and `github-script`. It fails closed:
  - a package-manager command outside a short allowlist (`npm ci
    --ignore-scripts`, `npm --version`, `npm config get`, `npm view`,
    `npm pack|publish … --ignore-scripts`);
  - a `docker run|create` without an `@sha256` image, or with any option
    outside a short list (`-d`, `--rm`, `--init`, `-i`, `-t`,
    `--read-only`, `--name`, `-p`, `--pull`, `-w`, `--network` other than
    host, `container:` or a variable, and `-v` read-only from under
    `${RUNNER_TEMP}/path` written out, with no `..` and no other
    variable, or from a named volume); any other `docker` subcommand that does more than
    read or stop containers, and `podman` or `nerdctl`;
  - a container action (`docker://`, or a local action that is not
    composite);
  - other runtime fetches (`pip install`, `curl` or `wget` piped to a
    shell, `sudo` or an interpreter, and the like);
  - a script path it cannot resolve, a `node`/`python` option that loads
    other code (`-r`, `--import`, `-m`), local code loaded by
    `github-script` or through `NODE_OPTIONS`/`PYTHONPATH`, a step shell
    other than bash or sh, and composite
    actions nested deeper than 5 levels.
  I checked the other 18 `id-token` jobs in
  `self-test.yml` and the jobs of the reusable workflows they call: none
  fetches code at run time.

- **`actions/app-config-read` signs out of Azure itself** (.github#220). With
  `login: true` its session is in the job's temp folder, not the runner user's
  `~/.azure`, and ends right after the read, also when the read fails. The
  logout steps of `config-read.yml` and both `pages-build-app*.yml` move into
  the action. **Breaking for a direct caller that runs `az` after the action
  with the action's sign-in** (none is known): sign in yourself, or sign in
  first and pass `login: false`.

- **Asset repos build the merged commit before it is tagged** (.github#196).
  `release-version.yml` has a new `source_sha` input: when set, it releases
  only if the default branch tip is that commit; otherwise a push run
  releases nothing (`released=false`, with a warning) and a milestone or
  `release_type` run fails so it can be started again (re-closing a milestone
  that is already released stays a no-op, .github#215). `assets-publish.yml` has a new `source_sha` output (the
  commit its build job built), and a dry run's artifact name ends in
  `-dry-run` so a dry run and a publish can share a workflow run. The asset caller in docs/assets.md runs an
  `assets-publish.yml` dry run first and passes its `source_sha` to
  `release-version.yml`, so a merge that does not build gets no tag, Release
  or package. Its `concurrency` group moves to the workflow, scoped to the ref
  (`release-version-${{ github.ref }}`), so the newest waiting run survives
  (push, milestone or manual). Callers that do not pass `source_sha` are
  unchanged.

- **Error messages encode the inputs they quote** (.github#197). A `%`, CR
  or LF in an input printed in an `::error::` line is now written as `%25`,
  `%0D` or `%0A`, so a CR in, for example, `app_prefix` can no longer end
  the message and start another workflow command (`::stop-commands::`).
  This covers `app-config-list.sh` (`Invalid app prefix`, `Invalid key
  prefix`), every other `fail()` helper in `scripts/*.sh` that printed its
  message raw, and the direct messages for `pr_number`
  (`app-verify-merge-ref.sh`), `turnstile_policy`
  (`check-turnstile-policy.sh` and its inline copy in `pages-build.yml`;
  the copy in `pages-build-app-config.yml` follows in #207) and
  `template_version_check` (`template-version-check.sh`), as
  `pages-build-app-guard.sh` and `actions/app-config-read` already did
  (#167). The new `scripts/workflow-command-escape.test.sh` (in `self-ci`)
  checks every such helper, the three messages and the `pages-build.yml`
  step. Error text is unchanged for normal values.

- **`pages-deploy-app.yml` setup guide: main-only login and the right Azure
  app** (.github#184; docs and the header comment only, no behaviour change).
  Both caller examples in `docs/pages.md` now run the deploy job only for a
  push or dispatch on `main`, so never on a pull request, build with
  `app_config: false` on pull requests, and pass the
  `client_id` of `ssd-gha-pages-deploy-prod`; `production_branch` must stay
  `main`. The docs, `README.md` and the
  workflow header say that callers only build on pull requests until #129,
  that the deploy app's credentials are for `refs/heads/main` only (never
  `pull_request`, singleton-sd/engineering#461) but that `main` alone is
  not enough (a plain `main` subject matches every job of a `main` run in
  the caller repo that may ask for an OIDC token), that no new caller
  credential is created until #129, that
  `kit-ui`'s credential is for its Storybook deploy only, and that the
  default `client_id`
  (`ssd-appconfig-gha-oidc-prod`) cannot read the token and must never get
  access to it.

- **`config-read.yml`: the Azure session stays in the job** (.github#208).
  With `login: true` it is kept in the job's temp folder and signed out after
  the read, also when the read fails, as both `pages-build-app*.yml`
  workflows do. With `login: false` nothing changes. **Caller impact:** none.

- **`pages-build-app.yml`: opt-in `app_prefix`, `app_config_snapshot` and
  `app_config_endpoint`; the store checks now hold on every route**
  (.github#202). An app frontend can read a snapshot of the prod store, as
  `pages-build-app-config.yml` can since .github#186. The two checks of that
  workflow moved into `actions/app-config-read`: only the exact address of
  the build store or the prod store, and the prod store only with
  `app_prefix`, both before the Azure sign-in; and a prod store read must
  give at least one public setting (`GHA_` keys do not count). The config
  job of `pages-build-app.yml` now keeps its Azure session in the job's temp
  folder and signs out after the read, as `pages-build-app-config.yml` does;
  both also sign out when the read fails. The caller
  check of `security-scan.yml` accepts `@v2` and `@v2.x.y` of
  `singleton-sd/*`, ready for .github#203; no `v2` tag exists yet. **Caller
  impact:** none expected. A caller that sets no store reads the same keys as
  before, and the build store's address may still end in a slash. A direct
  caller of the action, or of `config-read.yml`, now fails if it names a
  third address, or reads the prod store by label or for `GHA_` keys only.
  The shared CI identity cannot read the prod store yet (engineering#456), so
  such a prod store call fails today too, unless it brings its own identity.

- **`release-version.yml`: the first release after bare `X.Y.Z` tags links
  to the real previous tag** (.github#191). Its release notes and
  CHANGELOG heading linked to `compare/v0.2.1...v0.2.2`, from the local-only
  seed tag that is never pushed, so the page 404'd. They now link to
  `compare/0.2.1...v0.2.2`. Releases after a `vX.Y.Z` tag are unchanged.

- **`security-scan.yml` runner policy: a caller job may not ask for
  `singleton-release`** (.github#183). In private repos,
  `scripts/check-runner-policy.mjs` now fails any job in the caller's own
  workflows (and `workflow-templates/`) that names the `singleton-release`
  label in `runs-on`, or passes it in `runs_on` or `docker_runs_on` to a
  shared workflow (also when written literally inside an expression, in a
  reusable-workflow input whose name has `run` or `label` in it, or
  in the matrix as GitHub expands it for a runner that reads
  `${{ matrix.<key> }}`), or that asks, in a literal value, for a runner
  with no pool label (`[self-hosted]`, `[linux, arm64]`; one built from
  the matrix, or in a file GitHub does not run (`workflow-templates/`, a
  nested `.github/workflows`), is a warning; a runner group counts as
  a pool, and one named `singleton-release` as naming it; the release
  group's own name follows in #201), which
  GitHub may give the release runner. It fails on pull requests and
  pushes, for new and existing jobs, whatever the allow-list or the job's
  `if:` says. `security-scan.yml` checks the repository root's workflows
  for it whatever `working_directory` says (`--release-root`), and the
  scan fails on it even with `fail_on_findings: false`. Anything the check
  cannot resolve exactly (an expression from inputs, `needs` or
  `fromJSON`, a dynamic matrix, a matrix key some combination leaves
  undefined, a file it cannot parse (the existing YAML parse error still
  applies to files under the scan root), or a generic
  value such as `[self-hosted]` passed in a called workflow's own input,
  `runs_on` included when the workflow is not one of `.github`'s shared
  ones)
  is a warning, not this error, unless the value literally contains the
  label (a matrix value naming it counts whatever else the matrix holds;
  an unparseable file whose text names it counts too).
  Labels not written literally (vars, inputs, `needs` outputs,
  `format()`) are not seen. The check reports a request; it cannot stop the
  job from running in that same event, so the runner-group gap
  (engineering#506) stays open. Tests in
  `scripts/check-runner-policy.test.mjs`; docs/security.md. The shared
  `loadYaml` (`scripts/check-caller-contract.mjs`) now reads a YAML date
  (`SINCE: 2026-01-01`, as a value or a key) as its string instead of
  failing with a parse error, which also fixes caller-contract on such files. **Caller
  impact:** none found: no job in the 41 org repos this session could
  clone names the label or asks for a self-hosted runner without a pool
  label. A caller that does now fails its security scan.

- **`release-version.yml`, `assets-publish.yml`: the push token stays off
  the git command line and out of `.git/config`** (.github#177). New
  `scripts/git-auth-include.sh`, sourced by the step that runs git, writes
  the auth header to a 0600 git config file under `RUNNER_TEMP`, includes it
  through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n=include.path`, and removes it
  when the step ends (the #145 approach). An empty `extraheader` first drops
  any host-level header a stale `.git/config` still holds, so git sends
  exactly one.
  Before, `release-version`'s push job wrote the header to `.git/config`
  with `git config` (header on that command's argv, file mode from the
  umask), and `assets-publish`'s `pages` job passed it as `git -c` on every
  `ls-remote`, `clone` and `push`. `lib-publish.yml`'s `tag` job is moved to
  env-only auth by #172; the new check exempts its old line until then. New
  `scripts/git-auth-include.test.sh` in `self-ci`: real git against a local
  HTTP server, plus a policy check over the `run:` lines of every workflow,
  action and workflow template that fails if one puts an auth header on a
  git command line or in `.git/config` (scripts those lines call are not
  scanned). **Caller impact: none.** Inputs, outputs and push
  behaviour are unchanged.

- **`pages-build-app-config.yml`: input `app_config_endpoint`**
  (.github#186). A Pages site can read the prod App Configuration store on
  its own, without a change of the default for every caller (ADR-031
  migration plan, section 10). Only the build store and the prod store are
  accepted, and the prod store needs `app_prefix`: both are checked before
  the Azure sign-in. A prod store read that gives no public setting
  fails before the build. Tests in `scripts/app-config-read-store.test.sh`.
  **Caller impact:** none. Empty reads the build store, as before.

- **`actions/app-config-read` and `config-read.yml`: allowlist key
  prefixes before the read** (.github#167). The composite's first step,
  "Check key prefixes", runs before the OIDC guard and the Azure sign-in
  and refuses any `key_prefixes` entry other than `PUBLIC_`,
  `<NAME>_PUBLIC_` and `GHA_`, on every line. It is the same rule and
  error format as `pages-build-app-config.yml` (#161), so every route is
  covered: `config-read.yml`, `pages-build-app.yml`,
  `pages-build-app-config.yml` and direct callers. Before, any
  `^[A-Za-z_][A-Za-z0-9_]*$` prefix (for example `A`) read every matching
  non-secret build-store key into the log, the summary and `applied`. New
  `scripts/app-config-read-prefixes.test.sh` (in `self-ci`). **Caller
  impact:** none for the callers found. A search of the default branches
  of the 41 org repos this session could clone (the org repo list itself
  is not readable from it) found one direct caller, leasemate-marketing
  `preview.yml` (the default list, and `GHA_`), and no `config-read.yml`
  caller. A caller that lists another prefix now fails before the
  sign-in; widen the allowlist in a PR here if one needs it. The three
  prefix checks (this one, `pages-build-app-config.yml`'s and
  `scripts/pages-build-app-guard.sh`) now escape `%`, CR and LF in the
  message they print, so a rejected entry cannot start a second workflow
  command.

- **`pages-visual.yml`: GitHub API calls retry network errors, 5xx and
  rate limits** (.github#185). `githubClient` in `scripts/pages-visual.mjs`
  now retries a network error, a 5xx or a rate limit (429, or 403 with the
  rate-limit headers or message) up to twice: after 1s and 3s, or, for a
  rate limit, after GitHub's `retry-after` or `x-ratelimit-reset` (60s when
  it gives neither). A rate-limit wait over 60s, or one that would take
  the job's rate-limit waits past 90s in all, fails at once and says so. A
  POST is retried only after a rate limit, or for the cleanup's
  `minimizeComment` (idempotent): a comment is never posted twice. This
  covers every call in the gate, comment and cleanup commands. If the
  merged-pull-request read (#156) still fails after the retries, the
  existing last-verdict lookup decides instead of the error failing the
  gate: an open pull request with an earlier passing verdict stays green;
  on a merged pull request the lookup finds no earlier verdict, so the gate
  fails and the log says to re-run the job. Any other error still fails the
  gate. Errors carry `status`, `rateLimited` and `network`. Tests in
  `scripts/pages-visual.test.mjs`. **Caller impact:** none.

- **`scripts/check-node-setup.mjs`: follow repo scripts and remote action
  refs** (.github#137). A run step that starts a command with exactly
  `bash`, `sh`, `source` or `.` and one of this repo's script paths, or
  runs `./.github-workflows-src/scripts/NAME.sh`, is followed into that
  script (and sibling scripts it runs the same way). The paths are
  `.github-workflows-src` in a workflow, and in a composite
  `GITHUB_ACTION_PATH/../..` or a `REPO_ROOT` that the same step sets from
  it. Only the start of a command is read (line start, or after `;`,
  `&&`, `||`, `|`, `then`, `do` or `else`, outside quotes and `$( )`).
  A step with `uses: singleton-sd/.github/actions/NAME@REF` (owner and
  repo in any case) is read as the local `actions/NAME`. **Severity:** a
  hit found only by following a script or a remote ref is a `::warning::`
  that names the followed path, and the check still exits 0. A wrong
  failure would break callers' CI, and reading shell is never certain. A
  Node command in a run step itself, or in a run step of a local
  composite, still fails as before. The header lists what the follower
  does not see or can get wrong. No shared workflow is flagged or warned
  today. Test tooling only; no workflow input or output changes.

- **`pages-visual.yml`: a merged pull request stays green after its report
  expires** (.github#156). With no live report on a merged pull request (its
  `closed` event, or a later event for a label other than `visual-accepted`,
  whose #95 rule is unchanged), `visual-review` now passes and says the pull
  request is merged: its commit is already in the base. Before, a merged
  pull request older than its 14-day report turned red, because GitHub
  empties `pull_requests` on a merged pull request's runs, so no earlier
  verdict matched. The state and head are read from the pull request, not
  the event. A closed, unmerged pull request, a re-run for an older head,
  and a merged pull request while another open pull request has the same
  head commit go through the last-verdict lookup as before. Open pull
  requests and the #95 acceptance rules are unchanged. Test in
  `scripts/pages-visual.test.mjs`. **Caller impact:** none.

- **`autofix.yml`: the push token stays off the git command line**
  (.github#145). The push job's `Push` step now runs
  `scripts/autofix-push.sh`. It writes the auth header to a 0600 git config
  file under `RUNNER_TEMP`, includes that file through
  `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n=include.path`, and removes it on exit,
  the same approach as `app-verify-merge-ref.sh` (#144). Before, the header
  was a `git -c` argument, which other processes on the shared
  `singleton-home-1` runners could read from `/proc/<pid>/cmdline`. The
  script takes any token in `TOKEN`, so the App-token push in #154 reuses
  it. New `scripts/autofix-push.test.sh` (real git with a logging wrapper)
  in `self-ci`. **Caller impact: none.** Inputs, outputs and push behaviour
  are unchanged.

- **`actions/npm-publish`: the SemVer-tag check matches semver's grammar**
  (.github#179, post-merge review of #169). The check refused a full
  version with more than one leading `v` (`vv1.2.3`), which no semver 7
  treats as a range, so `npm publish` accepts it. It now refuses everything
  that semver 7.0 to 7.8 `validRange` treats as a range in any of those
  versions, plus the documented cases below, because npm's bundled semver
  varies by runner: `x.1` and `1.x.0` are ranges before 7.8.4, so they stay
  refused. Checked on about 465k structured and random candidate tags. New
  tests pin the x-part and prerelease cases. The comment names the
  remaining over-refusals: some numbers at or near `MAX_SAFE_INTEGER`, and
  versions over 256 characters. **Caller impact: none.** It only accepts
  more tags, and no caller passes `tag` today.

- **`app-config-read` and `pages-build-app-config.yml`: opt-in app prefix
  and snapshot read** (.github#82, ADR-031 plan P2, dual-mode). New
  optional inputs `app_prefix` (`<product>` or
  `<product>,<repo-or-service>`) and `snapshot` (`app_config_snapshot` in
  the workflow). With `app_prefix`, the read lists unlabeled
  `<prefix>:*` keys (or one snapshot), strips the prefix, lets the second
  prefix win, exports only names that start with `key_prefixes`, and skips
  every other key without printing it. A Key Vault reference in a selected
  key still fails, and so do app prefixes with no key at all (a typo or the
  wrong snapshot); one empty prefix warns. The listed keys go to a
  private temporary folder that is removed afterwards. Tests: `scripts/app-config-app-prefix.test.sh`, the new
  cases in `scripts/app-config-apply.test.mjs`, and
  `scripts/app-config-golden.test.sh`, which compares the label read's
  output on today's fixtures with golden files written before this change.
  **Caller impact:** none. Callers that do not set the new inputs get the
  same output as before, and the default endpoint is still the build store
  (ADR-031 Amendment 2).

- **`pages-build-app-config.yml`: allowlist `app_config_key_prefixes`**
  (.github#161). The `config` job's first step now refuses any prefix other
  than `PUBLIC_`, `<NAME>_PUBLIC_` and `GHA_`, before the checkout and the
  Azure sign-in. Before, a prefix such as `A` read every matching non-secret
  build-store key into the logs, the summary and the job output.
  Every line is checked, because `app-config-list.sh` reads every line of
  a multi-line list. The `pages-build-app.yml` guard
  (`pages-build-app-guard.sh`) had the same gap, checking only the first
  line, and now checks every line too.
  Tests in `scripts/pages-build-app-config-prefixes.test.sh` (`self-ci`)
  and `scripts/pages-build-app-guard.test.sh`.
  **Caller impact:** none for callers that keep the default
  (`PUBLIC_,NEXT_PUBLIC_,GHA_`), which includes leasemate-marketing; a
  caller that lists another prefix now fails.

- **`actions/npm-publish`: encoded error lines and stricter inputs**
  (.github#151). `scripts/npm-publish.sh` now encodes `%`, CR and LF in its
  `::error::` messages, as `npm-publish-guard.sh` does (#150), and refuses a
  control or non-ASCII character in `access`, `tag`, `dry_run` or
  `registry_check` before the value is used or printed, so a newline can no
  longer start a forged workflow command. `tag` must be an npm dist-tag
  (ASCII letters, digits, `.`, `_`, `-`, starting with a letter or digit)
  and must not be a SemVer version or range (`1.2.3`, `v1`, `x`,
  `1.2.3-rc.1`), which `npm publish` refuses; such a tag now fails before
  `npm pack`. Prerelease identifiers are matched as semver does, so a tag
  npm accepts such as `1.2.3-01` still passes. New
  `scripts/npm-publish.test.sh` (stubbed npm) in `self-ci`.
  **Caller impact:** a caller passing a `tag` with whitespace, `/`, `+` or
  another character outside that set now fails; no caller in the org
  passes `tag` today.

- **`pages-deploy.yml`: refuse a token for other repositories and an empty
  preview folder** (.github#92, .github#94). Before the App token is minted,
  the input check now requires `repository` to be empty or the caller's own
  repository name (one name: no list, no `owner/name`, no other repository),
  and the token is minted for the name taken from `GITHUB_REPOSITORY`.
  Before, a list could mint a `contents: write` token for several
  repositories, and an empty name (schedule runs) one for every repository
  the App can reach. An empty `preview_umbrella`, used as the production
  `clean-exclude`, would delete every PR preview, so it is refused. Tests in
  `scripts/pages-deploy-inputs.test.sh` (`self-ci`). **Caller impact:**
  none for the org starters, which pass `github.event.repository.name` (the
  caller's own name, or empty) and `pr-preview`. Refused now, at the first
  step: a `repository` that is not empty or the caller's own name (a list,
  `owner/name`, another repository), and a `preview_umbrella` that is not a
  folder path whose segments start with a letter, digit or `_` and hold
  only letters, digits, `.`, `_` and `-`. That refuses empty or blank
  values, a second line, a leading `/` or `-`, `.` and `..` segments
  (`.git` too), a trailing `/`, whitespace, quotes and glob characters.
  Nested umbrellas such as `docs/pr-preview` still work. The production
  and preview calls must pass the same value (as before), because
  production uses it as the clean deploy's `clean-exclude`.
  `pages-deploy-production.yml` still takes one top-level name only.

- **`actions/release-app-token`: mints only for the caller's own repository**
  (.github#164). A new first step, `scripts/release-app-token-repo.sh`,
  reads the repository name from `GITHUB_REPOSITORY` (set on every event)
  instead of `github.event.repository.name`, which is empty on some events
  and would have scoped the token to every repository the App can reach.
  The `repositories` input is now accepted only when it is empty or exactly
  that name; a list, an `owner/name` pair or another repository fails before
  the key is read, with one encoded `::error::` line. **Caller impact:
  none for current callers.** Every caller passes nothing or
  `${{ github.event.repository.name }}` (its own name); a caller that passed
  another repository or a list now fails.

- **Shared workflows: `npm ci` tries again on a network error**
  (engineering#449). About 2% of installs on the `singleton-home-1` runners
  stop with `ETIMEDOUT` when one registry download goes silent. The six
  pinned tool installs in `commitlint.yml`, `release-version.yml`,
  `pages-build-app.yml`, `pages-deploy-app.yml` and `lib-publish.yml` now go
  through `scripts/npm-network-retry.sh`: up to three tries, 5 s and 15 s
  apart, for network errors and registry 408, 429 and 5xx answers only. A
  lockfile, integrity or 404 error still fails at once. A silent download is
  dropped after 30 s instead of 5 minutes, and npm's own retries per request
  go from 2 to 1, so three tries fit in the 5-minute commitlint job. The npm
  flags, lockfiles and step order are unchanged, and callers change nothing.
  A try that hangs is stopped after 80 s, except the last one. npm reports
  success when an optional package (wrangler's Linux binaries) fails to
  download, so `scripts/npm-optional-missing.mjs` checks for that and the
  install runs again.

- **`pages-deploy-production.yml`: new output `skipped`** (.github#159).
  `true` when nothing was pushed because `main` has moved past the run's
  commit, empty after a deploy and on a dry run, so a caller can skip its
  live check for a commit that never goes live. **Caller impact: none**
  (a new output only; existing callers need no change).

- **`pages-build-app-config.yml`: App Configuration read in its own job**
  (.github#140). A new `config` job, the only one with `id-token: write`,
  checks out only this repository's helpers, reads the store, signs the
  Azure CLI out and passes the values on as outputs. The `build` job, which
  runs the caller's install, build, tests and browser tests, now has
  `contents: read` only, so caller code can no longer request an OIDC token.
  It writes the values into its environment through
  `scripts/pages-env-apply.mjs` (new `APP_CONFIG_PUBLIC_ONLY=false` mode: any
  well-formed prefix the caller lists, `GHA_` included, as before), checking
  the prefixes and the key count. **Caller impact: none.** Inputs, outputs
  and the caller job's permissions (`contents: read`, `id-token: write`)
  stay the same. The run gains a `<caller job> / config` check, and
  `<caller job> / build` keeps its name.

- **`self-test`: the live Cloudflare deploy runs only on `main`** (.github#136).
  `pages-deploy-app-live` now runs with `dry_run: true` on every pull
  request (Dependabot's included), so no pull request run logs in to Azure or
  gets the deploy token (Pato, engineering#147). The condition is computed once and shared by the deploy and the smoke. On a push to `main` (not by Dependabot, which stays dry with a warning) it deploys both
  throwaway projects and smokes them. A failure there fails `self-test`, so
  `self-release` does not move the tag. The pull request preview checks
  (`pr-<n>` URL, production left alone) are gone with the pull request
  deploy. No shared workflow changes.

- **`pages-build-app.yml`, `pages-deploy-app.yml`, `pages-smoke.yml`: set up
  Node before running it** (.github#134). The `config`, `plan` and `smoke`
  jobs ran `node` before any `actions/setup-node` step, so on the
  `singleton-home-1` runners (private callers), where Node is not on PATH
  until setup runs, they failed with exit 127. Each job now has a pinned
  `actions/setup-node` step (Node 24, `package-manager-cache: false`)
  before that step. `scripts/check-node-setup.test.mjs` no longer allows
  any exception. No input or output changes.

- **`pages-visual.yml`: shared visual review and preview comment**
  (.github#127). New reusable workflow that captures the caller's
  screenshots for the pull request head against its base, uploads the
  report, keeps one sticky comment and a pull request body block, and runs
  a `visual-review` gate on every event. The gate passes only on a report
  with no changed or new pages for the exact head commit, or when
  `visual-accepted` was added after that report: another label cannot pass
  it (#95) and a new commit or re-run makes an older acceptance stop counting. Closing hides the
  comment and removes the block unless the pull request was reopened (#99).
  New `scripts/pages-visual.mjs` with tests, `scripts/pages-visual-inputs.test.sh`
  and a `self-test` dry run on a fixture with a changed and an unchanged
  page. `dist_path` (default `dist`, validated like `pages-build.yml`'s)
  names the base build folder. Once the report expires (14 days) or is gone, a run
  started by another label keeps the last `visual-review` verdict for the
  head instead of failing; a change to `visual-accepted` still needs a live
  report. No existing workflow changes.

- **Docs: the held `pull_request` run after an autofix push** (.github#53).
  `docs/app.md#autofixyml` now records the second autofix push on
  nest-service-template (PR #59; same held run with no jobs), that GitHub
  marks the held run `failure` with no jobs when the PR merges (not a code
  failure), and Pato's reading of
  the repository's Actions settings: fork-PR workflows are off, so no
  setting is known to remove the run safely. Pato decided engineering#476
  on 23 Dec 2026: no CI-skip marker; autofix will push with an App token
  instead (.github#154). Until that ships the held run stays "expected, do
  not approve". No workflow change.

- **`app-verify.yml` and `lib-publish.yml`: opt-in docs-only skip**
  (.github#142). New input `docs_only_skip` (default `false`: no change).
  When it is on, a pull request whose changed files are all docs (any
  `*.md` except under `.changeset/` or `__snapshots__/`, or a `.md`, `.txt`,
  image or `.pdf` file under `docs/` at the root)
  skips the verify job, or lib-publish's `plan` on a dry run. A skipped job
  reports success, so required checks stay green. A new `changes` job
  (`contents: read`, no caller code) decides, from the merge commit and its
  first parent. Renames count as both paths and deletions count, so code
  moved into docs runs the full job. Any other file, event or error also
  runs the full job. In app-verify, lint and format checks are skipped
  with the rest (documented: leave it off if they read Markdown). New
  output `docs_only`. Matcher in
  `scripts/docs-only-changes.sh`, tested in `docs-only-changes.test.sh`
  (`self-ci`). The verify jobs and `plan` now `need` `changes` and use
  `!cancelled()`, and `changes` has `continue-on-error`, so a skipped or
  failed `changes` job never skips them or fails the run. On a skipped
  lib-publish plan, `version`, `tag` and `packed` are empty. lib-publish's
  `tag` and `record` conditions now start with `!cancelled()` and check
  `plan`'s (and `tag`'s) result explicitly. Without that, the `changes` job,
  which is skipped on every release run, would skip them through the
  implicit `success()`. The release behaviour is unchanged.

- **`security-scan.yml`: new caller-contract rule `job-permissions`**
  (.github#124). The caller contract now fails a job that calls a reusable
  workflow, or runs steps, with no `permissions:` block of its own. A
  top-level block does not count; `permissions: {}` does. It also fails
  `read-all` and `write-all`, at job or top level (docs/contract.md). **Caller
  impact:** after this release, a caller with such a job fails
  `security-scan` until the job declares its scopes. db-template,
  nest-service-template, react-app-template and leasemate-marketing (every
  caller this session could read) already pass. sdk-template and
  marketing-template could not be read from here.

- **`actions/npm-publish`: the guard refuses an invalid package name or
  version** (.github#91). A newline in `package.json`'s `name` or `version`
  used to add forged lines to the step outputs (`name=…@version=9.9.9`).
  The guard now refuses any control character in the name, version or
  package directory, a name that is not a valid npm package name, and a
  version that is not valid semver. It no longer trims spaces. Values in
  errors are shown escaped. A kit with a valid `package.json` sees no
  change. One with a leading `v` or spaces in `version`, which npm used to
  clean up, now fails and must fix `package.json`.

- **`self-ci` checks actionlint's sha256 before using it** (.github#93), with
  the same pinned version and linux_amd64 checksum as `security-scan.yml`.
  New `scripts/release-download-checksum.test.sh` (`self-ci`): each of this
  repo's known tool-download steps must fetch every release archive in one
  fixed form and check it with `sha256sum -c` against a pinned env hash on
  the very next line; self-ci's actionlint pin must match security-scan's;
  and any new step that mentions a release download fails until it is
  checked and listed. This repo's CI only; callers need no change.

- **`app-verify.yml`: optional `.template-version` check** (.github#60;
  Pato, decision card on react-app-template#11, 18 Dec 2026: "Shared
  app-verify input"). New input `template_version_check` (default empty:
  no change), set to the template repo, for example
  `singleton-sd/react-app-template` (templates that record a commit SHA;
  not db-template, whose copies record a release tag). Each verify job then requires
  `.template-version` in `working_directory` to hold a 40-character
  lowercase commit SHA; the template's `UNSET` marker passes only in the
  template repo itself. A missing, empty or other file fails before the
  install, naming the template README step
  (`scripts/template-version-check.sh`, tested in `self-ci` and
  `self-test`). Callers opt in; react-app-template follows up in its own
  `ci.yml`.

- **`autofix.yml` and `app-verify.yml`: CI after an autofix push verifies
  the PR merge result** (.github#55; Pato, 18 Dec 2026, option A). New
  `app-verify.yml` input `pr_number` (default empty: no change). On a
  `workflow_dispatch` run with it set, every verify job checks that
  `refs/pull/<n>/head` is the dispatched commit, then checks out
  `refs/pull/<n>/merge` once it merges that commit (retried for about 2.5
  minutes while GitHub recomputes it), before any caller code runs; a merge
  conflict or a wrong number fails the run instead of verifying other code
  (`scripts/app-verify-merge-ref.sh`, tested in `self-ci`). `autofix.yml`
  sends `inputs[pr_number]` on its dispatch when the PR head's
  `ci_workflow` declares a `pr_number` `workflow_dispatch` input, and
  dispatches as before, with a notice, when it does not. Callers opt in by
  declaring the input and passing `pr_number: ${{ inputs.pr_number }}` to
  app-verify (`docs/app.md#autofixyml`).

- **Browser tests and site outputs in the marketing Pages builds**
  (.github#128). `pages-build.yml` and `pages-build-app-config.yml` take an
  optional `browser_test_script` (default empty, so existing callers are
  unchanged). It runs the site's own browser tests against the built site
  before the upload; a failure, or a change to the built files, fails the
  build. Both workflows now output
  `site_url` (the home page's canonical URL, empty when it has none or it
  is over 2000 characters) and
  `site_title`, so callers can pass them to `pages-smoke.yml`. New
  `scripts/pages-build-site-meta.test.sh` (`self-ci`) and a `self-test`
  check of the fixture's outputs. `pages-build-app-config.yml` now signs the
  Azure CLI out right after the App Configuration read, before the build
  and every later caller script.

- **`lib-publish.yml`: optional Storybook deploy to Cloudflare Pages**
  (.github#125, kit-ui D-KIT-3). New input `storybook_pages_project` (off
  by default; callers that don't set it see no change), with
  `storybook_cloudflare_account_id` and optional `storybook_script`,
  `storybook_output`, `storybook_key_vault_name`,
  `storybook_token_secret_name` and `storybook_azure_client_id`. After a
  successful publish, `storybook-build` (read tokens only) builds the
  Storybook from the release commit and `storybook-deploy` deploys it with
  pinned wrangler, reading the Cloudflare token from Key Vault over a
  main-only identity. The deploy never runs on a dry run, a pull
  request event or a ref other than the default branch (engineering#434),
  and a failure there reports that the packages are already published.
  New outputs `storybook_artifact` and `storybook_url`. Since .github#173
  the deploy goes through `pages-deploy-app.yml` as
  `ssd-gha-pages-deploy-prod`; the release identity never gets the token.
  Docs: `docs/lib.md`.

- **New `pages-deploy-production.yml`** (.github#126): production deploy for
  marketing Pages sites with the singleton-release App key from Key Vault over
  main-only OIDC (`actions/release-app-token`); no repository secret.
  Callers grant `contents: read` and `id-token: write` and set the
  `AZURE_RELEASE_*` variables. The preview folder input is checked before
  any token or push: empty fails, so production can no longer wipe the PR
  previews (#94). The token is always scoped to the caller repository (no
  `repository` input, #92). Deploys of one repository wait in the
  `pages-publish-<owner>/<repo>` queue (`queue: max`), so no waiting run is
  cancelled, and a run whose commit `main` has moved past pushes nothing
  instead of rolling production back. `pages-deploy.yml` and its callers
  are unchanged. New `scripts/pages-publish-production.sh` and its test
  (`self-ci`).

- **Node is set up before shared scripts run on `singleton-home-1`**
  (.github#133). Those runners keep Node in the tool cache only, so a step
  that ran `node` before `actions/setup-node` failed with exit 127.
  `autofix.yml` (the gate and loop guard in `fix`; the patch check and
  dispatch check in `push`), `assets-publish.yml` (`build` plan) and
  `config-read.yml` (`actions/app-config-read`) now run a pinned
  `actions/setup-node` (Node 24, no package-manager cache) first. In
  `autofix.yml` it runs before the gate and before any caller checkout.
  New `scripts/check-node-setup.mjs` (tested in `self-ci`) fails when a
  shared workflow step runs `node`, `npm`, `npx`, `pnpm` or `corepack`, or
  uses a local composite that does (nested ones too), before a setup in its
  job. A setup with an `if:` covers only later steps with the same `if:`.
  It cannot see Node run inside a called script (`bash scripts/x.sh`),
  remote `singleton-sd/.github/actions/X@v1` refs or third-party actions
  (.github#137). The Pages workflows still have the problem (.github#134).
  Callers need no change.

- **`release-app-token` logs in to Azure without a subscription** (.github#122).
  The step only reads one Key Vault secret, so it now uses
  `allow-no-subscriptions: true`. The OIDC path needs `azure-client-id`,
  `azure-tenant-id` and `key-vault-name`; `azure-subscription-id` is
  deprecated and ignored. Fixes Release in app repos whose
  `vars.AZURE_SUBSCRIPTION_ID` is the app subscription, which the release
  identity cannot see (poc-plattform-kit#427). Callers need no change.

- **Private-repo CI moves to the `singleton-home-1` amd64 runners**
  (.github#120). When `runs_on` / `docker_runs_on` is empty and the caller
  repo is private, the shared workflows now default to
  `["self-hosted","linux","amd64","singleton-home-1"]` instead of
  `singleton-ci` (and, for Docker `services:` / `docker run` jobs, instead
  of `singleton-ci-docker`). `linux/arm64` image builds stay on
  `singleton-ci-docker`: `app-image.yml`, and every `app-verify.yml` job
  when `image_smoke` is true. `db-migrate.yml`, public callers
  (`ubuntu-latest`), explicit `runs_on` / `docker_runs_on` and the `self-*`
  workflows are unchanged. `security-scan.yml`'s actionlint also accepts the
  `singleton-home-1` and `amd64` labels. Opt out per caller by passing the
  coolify-1 labels in `runs_on` / `docker_runs_on`.

- **New `assets-publish.yml`** (.github#112): the shared publish for brand
  asset repos, called after `release-version.yml` released. `build`
  (`contents: read`) is the only job that runs caller code; `npm`
  (Trusted Publishing) and `pages` (App token via `actions/release-app-token`)
  hold `id-token: write`, install nothing and verify the artifact with
  `scripts/assets-publish.mjs`. gh-pages gets the latest catalog and an
  immutable `releases/<version>/`; the GitHub Release gets the catalog
  archive and checksum. Docs: `docs/assets.md`.
- `release-version.yml`: when a repository has no `vX.Y.Z` tag yet but has
  bare `X.Y.Z` tags on the branch (release-it), the highest one is the last
  release, so the next one continues from it instead of restarting at 0.0.1.
- **Callers must grant `id-token: write`** (.github#110 PR 2).
  `release-version.yml` and `lib-publish.yml` now mint the singleton-release
  App token with `actions/release-app-token`, reading the key from Key Vault
  over main-only OIDC. GitHub checks a reusable workflow's job permissions
  against the caller's grant when the run starts, so a caller without
  `id-token: write` fails before any job runs, dry runs included.
  `RELEASE_APP_PRIVATE_KEY` is still accepted as the fallback when the
  caller has none of the `AZURE_RELEASE_*` variables.
- `release-version.yml` is now two jobs. `plan` (`contents: read` only)
  runs semantic-release into a local copy and uploads the release commit
  and tag as a git bundle. `push` (the only job with `id-token: write`)
  installs nothing and runs no npm or caller code: it verifies the bundle
  with `scripts/release-version-push.mjs` (one commit on the source;
  only `CHANGELOG.md` and the `package.json`/lockfile version change), then
  pushes the commit and tag atomically and creates the GitHub Release. New
  outputs `source_sha`, `release_sha` and `artifact`.
- `lib-publish.yml`: the `tag` job (no install, no package code) holds
  `id-token: write` and runs git with hooks and fsmonitor off.
- New `scripts/check-release-app-token-policy.sh` (`self-ci`): only
  `actions/release-app-token` mints the singleton-release token, the key
  reaches nothing but its `private-key` input, and in the release
  workflows only the token job holds `id-token: write`. `pages-deploy.yml`
  is deferred: its previews run on pull requests, which a main-only
  credential never serves.
- `actions/release-app-token` (.github#110 PR 1): mints the
  singleton-release App token with the key read from Key Vault over GitHub
  OIDC. The release app's federated credentials accept `refs/heads/main`
  only, in GitHub's immutable-ID subject format
  (`repo:singleton-sd@275041854/<repo>@<id>:...`), so another branch
  can no longer mint a token that bypasses main's rules. A passed
  `private-key` is the transition fallback, used only when no
  `AZURE_RELEASE_*` input is set. `self-release` uses it now and no longer
  reads `RELEASE_APP_PRIVATE_KEY`. New `self-test` job
  `release-oidc-subject`: main is accepted, a pull_request subject is
  refused with `AADSTS70021x`. `scripts/azure-kv-read.sh` gains
  `AZURE_KV_WRITE_TO=output`. `release-version`, `lib-publish` and
  `pages-deploy` move in PR 2, after callers grant `id-token: write`.
- Runner allowlist (.github#70 close-out): removed the job-kit `image`,
  sync-kit `image`/`publish` and template-wide `image-test` entries. Those
  jobs now run on `singleton-ci-docker`. Only tts-api `publish` stays,
  until its publish-only runner exists (#102).
- `release-version.yml` (first caller feedback, react-app-template#27):
  `release_type: auto` means "commit types decide", so a
  `workflow_dispatch` choice needs no empty option (actionlint rejects
  one). Closing a milestone whose title doesn't start with `v<digit>`
  ("Visual polish") is now a clean no-op (`released=false`) rather than a
  failure. The caller example puts `concurrency` on the job.

- `lib-publish.yml` classifies commits and writes release notes with
  semantic-release's commit-analyzer and release-notes-generator
  (.github#101). Inputs, outputs, the four-job split, annotated tags and the
  recovery record are unchanged. A revert that names the reverted commit
  (`This reverts commit <sha>.`) now releases a patch, and the GitHub
  Release body carries the notes. The caller's Node must be
  20.8.1 or later.

- `self-release` asks for the `self-ci` and `self-test` check runs by name.
  It used to read only the first 100 check runs of a commit. Once a commit
  had 101, `self-ci` fell off that page and no tag was cut (the missing
  v1.18.0 for #106).

- New `commitlint.yml` and the shared rules in
  `release/commitlint/commitlint.config.mjs` (.github#101): lint every
  commit a PR adds (types `build`, `chore`, `ci`, `docs`, `feat`, `fix`,
  `perf`, `refactor`, `revert`, `style`, `test`; merge commits ignored).
  CI always uses this copy; callers copy it for a husky `commit-msg` hook.

- New `release-version.yml` (.github#101): semantic-release for templates,
  libs and SDKs. Every merge to the default branch bumps from conventional
  commits (fix/perf patch, feat minor); a breaking commit fails unless a
  closed milestone named `vX.Y.Z ...` or `release_type: major` asks for the
  major. One `chore(release): vX.Y.Z [skip ci]` commit (CHANGELOG.md,
  package.json), tag `vX.Y.Z`, GitHub Release, pushed by the
  singleton-release App. semantic-release installs from
  `release/semantic`'s lockfile with `--ignore-scripts` before the token
  exists; caller release config is refused, npm lifecycle scripts, git hooks
  and husky are off. The first release of a repo with no tag is 0.x.
- Fix (engineering#189, found by nest-service-template#52): `app-verify.yml`
  sets `TESTCONTAINERS_RYUK_DISABLED=true` on its Docker jobs.
  singleton-ci-docker refuses bind mounts and Ryuk bind-mounts the Docker
  socket; the runner's post-job wipe removes leftover containers
  (.github#105).
- `lib-publish.yml` (engineering#189, reported by db-lib): with
  `docker: true` the test step sets `TESTCONTAINERS_RYUK_DISABLED=true`.
  singleton-ci-docker refuses bind mounts, and Ryuk bind-mounts
  `docker.sock`.
- Docs (#81 follow-up): ordinary CI runs on coolify-1 in private repos, not
  ubuntu-latest; `docs/security.md` sends Docker jobs to
  `singleton-ci-docker`, not the allow-list.

- Runner policy (.github#70, reported by nest-service-template): a hosted
  job whose `if:` runs it only in public repos
  (`github.event.repository.visibility == 'public'`, or
  `format('{0}', github.event.repository.private) == 'false'`, in an `&&`
  chain) is no longer flagged. `!github.event.repository.private` still is:
  it is true on schedule runs.
- Docs: `image_smoke` uses QEMU only on non-ARM64 runners.

- Fix (.github#70, found by db-template): `app-verify.yml` `image_smoke`
  failed on `singleton-ci-docker` at "Set up Docker Buildx", because the
  runner refuses privileged containers. It now uses the `docker` driver on
  self-hosted runners, as `app-image.yml` does.
- On self-hosted runners, `app-verify.yml` (`image_smoke`) and
  `app-image.yml` run `chmod -R a+rX` on the build context before the build:
  the coolify-1 runners check out with umask 077, so a non-root image user
  could not read files copied from the context.

- New `docker` input on `app-verify.yml` and `lib-publish.yml` (.github#70,
  reported by db-lib): `docker: true` sends `verify` (app-verify) or `plan`
  (lib-publish) to `singleton-ci-docker` in private repos, for Testcontainers
  or docker compose suites that `services:`, `image_smoke` or `redis` do not
  reveal. lib-publish `tag`, `record` and `publish` stay on `runs_on`.
- `app-image.yml`: comments now say which BuildKit builds on self-hosted
  runners, and that a `docker_runs_on` override must be arm64.

- `app-image.yml` `build` and `push` move to `singleton-ci-docker` in private
  repos (.github#70), with a `docker_runs_on` input. On self-hosted runners,
  buildx uses the `docker` driver (the runner refuses privileged containers,
  so `docker-container` BuildKit cannot start); its OCI export needs the
  containerd image store. QEMU is skipped on ARM64. `push` fails early if
  `skopeo` is missing.

- The Pages and config workflows move to `singleton-ci` in private repos too
  (.github#70): `config-read.yml`, `pages-build.yml`,
  `pages-build-app-config.yml`, `pages-build-app.yml`, `pages-deploy.yml`,
  `pages-deploy-app.yml` and `pages-smoke.yml` get a `runs_on` input with the
  same default as the other shared workflows. On a self-hosted runner,
  `pages-build-app.yml` installs Playwright browsers without `--with-deps`
  (no sudo there; the host carries the system libraries). New
  `scripts/runner-routing.test.sh` fails if a shared workflow job skips
  `runs_on`/`docker_runs_on`.

- All shared-workflow CI in private repos moves to the `coolify-1` runners
  (.github#70; Pato, 19 Dec 2026, 3:24 PM AEDT). Public callers keep
  `ubuntu-latest`.
  - Docker jobs go to `singleton-ci-docker`
    (`[self-hosted, linux, arm64, singleton-ci-docker]`, a Docker engine in
    an unprivileged Incus container that wipes containers, volumes, networks
    and the workspace after every job): the `app-verify.yml` services
    variants, `verify` with `image_smoke`, and `lib-publish.yml` `plan` with
    `redis`. New `docker_runs_on` input on both workflows overrides it.
    `app-image.yml` follows in its own PR, once skopeo and BuildKit are
    confirmed on that runner.
  - Write-token jobs go to `singleton-ci` with the rest: `autofix.yml` `push`,
    `lib-publish.yml` `tag`, `record` and `publish`, `db-template-sync.yml`
    `sync`.
  - QEMU setup is skipped on ARM64 runners, which build `linux/arm64`
    natively. lib-publish removes its Redis container before and after the
    tests. `security-scan.yml` accepts the `singleton-ci-docker` label in
    actionlint, and its runner policy also checks a hosted `docker_runs_on`.

- `security-scan.yml` gains a runner policy check (.github#70). In a
  private repo, a pull request that adds a job on a GitHub-hosted runner
  (`ubuntu-*`, `macos-*`, `windows-*`), or switches one to it, fails unless
  `scripts/runner-allowlist.json` lists the job with a reason. Hosted jobs
  that were already there only warn, so existing repos keep passing while
  they move. Public repos are skipped.

- `self-ci` and `self-test` cancel an older run when a PR gets a new push.
  Runs on `main` are keyed by commit and never cancel, because self-release
  waits on them (#69). README gains "Concurrency in callers": callers own
  run-level concurrency; the reusable workflows add none.

- `security-scan.yml`: actionlint accepts the org CI runner label
  `singleton-ci` (.github#70), so callers that move jobs to
  `[self-hosted, linux, arm64, singleton-ci]` don't fail `runner-label`
  without a `.github/actionlint.yaml` of their own.

- CI jobs that need no Docker and hold no write token now run on the
  `singleton-ci` runner (`[self-hosted, linux, arm64, singleton-ci]`) when
  the event says the caller repo is private (.github#70; Pato, 19 Dec 2026,
  12:41 PM AEDT). Covered: `app-verify.yml` `verify` (without
  `image_smoke`), `security-scan.yml`, `lib-publish.yml` `plan` (without
  `redis`), `autofix.yml` `fix` and `db-template-sync.yml` `check`. Public
  callers and schedule runs (whose event has no repository) keep
  `ubuntu-latest`. Each of these workflows gets a `runs_on` input (a JSON
  label list) to override the choice. These stay on `ubuntu-latest`: jobs
  that need Docker (the `app-verify.yml` services variants, `verify` with
  `image_smoke`, `lib-publish.yml` `plan` with `redis`) and jobs that hold a
  write token (`autofix.yml` `push`, `lib-publish.yml` `tag`, `record` and
  `publish`, `db-template-sync.yml` `sync`), so a write token never shares a
  machine with caller code. `security-scan.yml` installs arm64 scanners on
  ARM64 runners, and fails with a clear error when `python3-yaml` is
  missing and there is no sudo.

- `pages-build-app.yml` and `pages-deploy-app.yml` get an opt-in `functions`
  input (default `false`, #66; ADR-026 Amendment 19 Dec 2026, engineering#171).
  With it, the build compiles the caller's `functions/` folder with the
  pinned wrangler into `_worker.js`, plus a `_routes.json` that must include
  only `/api/bff/*` (the ADR-033 proxy). The deploy accepts that worker and
  nothing else. With it off, any `_worker.js` is still refused. The new
  `scripts/pages-app-output-check.sh` holds the shared check.
- New `db-template-sync.yml` (area `db`, engineering#162). It opens a PR in a
  `<p>-db` copy that merges the newest db-template release through the
  pinned `AndreasAugustin/actions-template-sync` v2.6.0. Tokens come from
  the read and write Apps via the pinned `actions/create-github-app-token`;
  the keys are repo secrets copied from Key Vault, and the job has no
  `id-token`. Skips in db-template and without the credentials. Self-test
  covers the skip and dry-run paths. Dependabot puts the action in its own
  `template-sync` group (Pato reviews every bump).
- `app-verify.yml` and `lib-publish.yml` get a `test_node_auth_token` input
  (default `false`, engineering#150; opt-in by Pato's decision on PR #62).
  With it set, the test step gets `node_auth_token` as `NODE_AUTH_TOKEN`, so
  a test that builds an image with a private `@singleton-sd/*` dependency
  (db-template's `test/image.test.ts`) gets the same token as install.
  Without it, with no token, or on a fork's pull request, `NODE_AUTH_TOKEN`
  is unset on the test step, as before. `app-verify.yml` has no default
  there (the caller passes it, as for install); `lib-publish.yml` uses its
  `GITHUB_TOKEN` default, as for install. Pass a `packages: read` token
  only: tests and their dependencies run with it. The `image_smoke` check
  that the value is in no image layer or config is unchanged.
- Self-test: `pages-deploy-app-live` deploys to two throwaway Cloudflare
  Pages projects for real (production on `main`, `pr-<n>` on same-repo PRs)
  and smokes them; previews must leave production alone (#51). README
  statuses: `pages-build-app.yml` active (ADR-026 D3 approved), and
  `db-migrate.yml` live runs wait only for the first `<p>-db` repo.
- **Security:** `app-verify.yml` (install and image smoke, all four job
  copies), `lib-publish.yml` (plan and install), `app-image.yml` (build and
  its secret scan) and `pages-build-app.yml` (dependency fetch) give no
  token on a fork's pull request, whatever the caller passes as
  `node_auth_token` (#61). `pnpm install` and the image builds run the
  fork's own scripts and Dockerfile, and a fork's `.npmrc` can send
  `${NODE_AUTH_TOKEN}` to another host even with `--ignore-scripts`. A fork PR whose project needs a private package now fails
  install (callers that guard already behaved this way).
- Docs: `autofix.yml` explains the `action_required` `pull_request` run that GitHub holds after an autofix push: it is expected and must not be approved (#53).
- **Breaking for every `lib-publish.yml` caller:** the recovery record
  `lib-publish.json` is written by a new `record` job instead of the tag
  job (#58, Pato, engineering#146 B). The call job must now grant
  `contents: write` (GitHub refuses the call otherwise). The `record` job is
  the only one with it, uses `GITHUB_TOKEN`, and checks out no caller code;
  the App token now only pushes the release commit and tag. `publish` waits
  for `record`. The Release is now made by `github-actions[bot]`, so it no
  longer starts `release` workflows.
- `autofix.yml` skips, with a notice and no push, when the PR head's
  `ci_workflow` file is missing or has no `workflow_dispatch` trigger
  (#54). Before, a branch cut before the caller adopted autofix got the
  autofix commit pushed, the dispatch failed with 422, and the new head had
  no checks. The trigger is parsed from the top-level `on:` in any form;
  mentions in comments or other keys do not count. The push job checks
  again before it pushes.
- **Security, breaking for every `autofix.yml` caller:** `autofix.yml` no
  longer accepts `node_auth_token` (#56). A caller's `secrets.GITHUB_TOKEN`
  carried the call job's `contents: write`/`actions: write` into the fix
  job's `pnpm install`. The fix job now installs with its own read-only
  token (`contents: read`, `packages: read`) and proves it on every run with
  a write probe that must answer 403 (`scripts/token-write-probe.sh`; a
  self-test job proves a write token answers 422). A passed
  `node_auth_token` fails the run. Every caller must also grant
  `packages: read` on the autofix call job (GitHub refuses the call
  otherwise) and pass no secrets. The input is removed in v2 (Pato, 18 Dec
  2026: fix on v1 now).
- Added reusable `autofix.yml` (#49; Pato, decision card "Auto-fix", 18 Dec
  2026). On same-repo pull requests a read-only job runs the caller's fix
  commands (default eslint `--fix`, prettier `--write`) and uploads a patch;
  a separate job with `contents: write` and no caller code checks the patch
  (no `.github/`, deletes, mode changes, symlinks, binaries, or paths
  outside `working_directory`), commits `style: autofix lint and format`,
  pushes without force and starts the caller's CI with `workflow_dispatch`.
  Fork PRs are skipped and an autofix head is never fixed again.
- Added reusable `pages-deploy-app.yml` (#32; ADR-026 amendment 18 Dec
  2026). It deploys one or more `pages-build-app.yml` outputs to Cloudflare
  Pages with wrangler pinned in `tools/wrangler` (lockfile,
  `npm ci --ignore-scripts`, installed before the token is read). Production
  on `production_branch`, `pr-<n>` previews for same-repo pull requests,
  fork pull requests skipped. The token comes from Key Vault over OIDC; the
  output must have `index.html` and no `_worker.js`. Self-test covers
  `dry_run`; the live test waits for engineering#147.
- `lib-publish.yml` keeps a recovery record and checks existing versions
  (#41). The tag job attaches `lib-publish.json` (release commit, folders,
  tarball sha512 per package) to the tag's GitHub Release. The new
  `resume_tag` dispatch input finishes a recorded release from its commit
  and folders after the artifact has expired or packages have moved. A
  version already on the registry counts as published only when its
  `dist.integrity` matches the record, or the freshly packed tarball when
  there is no record; otherwise the run fails. `lib-publish-verify.mjs`
  prints a third column, the tarball integrity.
- Added reusable `db-migrate.yml` (#28; the `db` area opened 18 Dec 2026). It
  sends a `<p>-db` migrate image, built by `app-image.yml` and passed by
  digest, through `actions/deploy-spool` with `kind: db-migrate` on the
  repo's own runner; only `migrated` passes, and no database credential is
  on the runner. A live run refuses anything but a push to `main`
  (`scripts/db-migrate-guard.sh`). Live runs wait for engineering#63;
  self-test exercises `dry_run`.
- `lib-publish.yml` has a new optional `redis` input (default `false`,
  #42). It starts the same digest-pinned Redis image as `app-verify.yml`,
  waits until it is healthy, and sets `REDIS_URL` for the test step only.
  `scripts/redis-image-pin.test.sh` fails if the two pins drift. Self-test
  job `lib-publish-redis` pings it from the fixture's `test:redis` script.
- `app-verify.yml` has a new optional `postgres` input (default `false`,
  #44). It starts a digest-pinned, health-checked `postgres:17.12-alpine`
  service container and sets `DATABASE_URL` for the test step only. Jobs
  are `verify-postgres` (Postgres) and `verify-postgres-redis` (with
  `redis: true`); `verify` and `verify-redis` run as before for callers
  that do not set it. `scripts/app-verify-jobs.test.sh` keeps the four job
  copies identical.
- Added reusable `app-image.yml` (part of #27): builds one linux/arm64
  image from the caller's Dockerfile to an OCI archive with read tokens
  only, checks the architecture, the `org.opencontainers.image.revision`
  label and that the read token (a BuildKit secret) is in no layer
  (`scripts/oci-archive-check.py`), then pushes the same archive to
  `ghcr.io/<owner>/<image>:<sha>` with `skopeo --preserve-digests` in a job
  with `packages: write` and no build. Outputs the digest for
  `deploy-spool`. Input guard: `scripts/app-image-guard.sh`.
- Added composite `actions/deploy-spool` (part of #27): writes one
  schema-2 spool request (image digest plus every Coolify service to
  restart, or `kind: db-migrate`) and waits for the hook's status; only
  `deployed` or `migrated` passes, and failed services are named. Client:
  `scripts/deploy-spool.py`, tested against a fake hook by
  `scripts/deploy-spool.test.sh`. Real deploys need engineering#26.
- `app-verify.yml` passes `node_auth_token` to the `image_smoke` build as
  BuildKit secret `NODE_AUTH_TOKEN` (#38), so a Dockerfile that installs
  private `@singleton-sd` packages builds. The job then fails if the token
  value is in any image layer or the config (gzip, zstd or plain). Without
  the secret the smoke build gets `GITHUB_TOKEN` (not on fork pull
  requests), as in `app-image.yml`.
- Added reusable `lib-publish.yml` (#26): releases one or more
  `@singleton-sd` packages to GitHub Packages at one shared version and one
  `vX.Y.Z` tag. Plan/build/pack runs with read tokens only, the
  `singleton-release` App token pushes the bump commit and tag atomically,
  and `GITHUB_TOKEN` publishes the tarballs in a job with no install. Majors
  are never automatic (`major: true` on `workflow_dispatch` only);
  `force_release` covers `<p>-db` migration releases. The planner,
  `scripts/lib-release.mjs`, comes from config-kit's `scripts/release.mjs`
  and is tested by `scripts/lib-release.test.mjs` (including a real git
  push to a local remote). `self-test` runs a two-package `dry_run`.
- New `pages-build-app.yml` (ADR-026 D3) for React app frontends that ship to
  Cloudflare Pages. A `config` job with `id-token: write` reads
  `PUBLIC_*` App Configuration values without checking out caller code; a
  `build` job with `contents: read` and `packages: read` installs private
  `@singleton-sd` packages, builds, runs the app's e2e and uploads the
  output. Only `PUBLIC_` / `<NAME>_PUBLIC_` prefixes are allowed. Additive:
  `pages-build.yml` and `pages-build-app-config.yml` do not change.
- `setup-pnpm-node` accepts a `mise.toml` that names Node (`[tools] node = "22"`,
  `node = { version = "22" }` or `[tools.node] version = "22"`) on runners with
  Python older than 3.11, which have no `tomllib`. Before, such a file was
  refused there.
- No behaviour change: the `setup-pnpm-node` "Resolve Node version source"
  step and the `self-release` "Plan version" step now live in
  `scripts/setup-pnpm-node-resolve.sh` and `scripts/release-plan.sh`, so they
  are tested directly. `scripts/setup-pnpm-node-resolve.test.sh` checks each
  refusal by its error text (including a valid version file outside the
  workspace) and that no version file content reaches the log or outputs.
  `scripts/release-plan.test.sh` runs the stale policy against a fake `gh`.
  `self-test` also checks that a comments-only `.nvmrc` fails.
- `self-release` no longer tags a commit that is behind (or diverged from)
  the latest `v1.x.y` tag, so an older commit can never get a newer version.
  A late `workflow_run` for an older commit is skipped with a notice; a
  `workflow_dispatch` for one fails, and so does any run when the latest tag
  is not on main's history (a stray tag would otherwise stall releases
  silently). A commit that already has an older `v1.x.y` tag counts as older
  too, so a dispatch for it fails instead of passing as a skip, and a stale
  target is reported as stale even with a `release:major` label. `v1` is not
  moved in these cases.
- Path inputs are confined to the workspace. `pages-build`,
  `pages-build-app-config` and `pages-deploy` validate `working_directory` and
  `dist_path` right after checkout; `app-verify` validates `working_directory`,
  `dockerfile` and `context`; `setup-pnpm-node` validates `working_directory`
  and `node_version_file`. Paths that resolve outside the workspace (absolute,
  through `..`, or through a symlink) and characters outside `[A-Za-z0-9._@+/-]`
  now fail the job. Still accepted: `..` that stays inside (for example
  `node_version_file: ../../.nvmrc` from `apps/web`) and an absolute
  `working_directory` inside the workspace (`${{ github.workspace }}/site`);
  `dist_path`, `dockerfile`, `context` and `node_version_file` stay relative to
  `working_directory`. The Pages workflows check `dist` again after the build
  (the directory and every symlink in it), and `app-verify` checks
  `dockerfile` and `context` again before the image build, so a symlink the
  build left pointing outside is caught. These checks guard against mistaken
  or hostile inputs, not against repo code in the same job, which already has
  the job's full access. `app-verify` keeps its existing stricter input rule
  on top (no `..` at all, no `@` or `+`). Shared rule: `scripts/workspace-path.sh`.
- `setup-pnpm-node` no longer reads the version file itself; `actions/setup-node`
  parses it, so `node_version_file` may be any format setup-node supports
  (`.nvmrc`, `.node-version`, `.tool-versions`, `mise.toml`, `package.json`
  with `engines.node`, `volta.node` or `devEngines.runtime`; `volta.extends`
  is refused because it points setup-node at another file). The resolve step no
  longer echoes the file's content. A version file that names no version
  (empty, comments only, a `package.json` without a Node entry) fails instead
  of letting setup-node fall back to the runner's Node
  (`scripts/node-version-file-check.py`).
- Added reusable `app-verify.yml` for NestJS and React/Vite apps
  (typecheck, lint, format, build, test; optional Redis, `pnpm audit
  --prod`, arm64 image smoke that does not publish).
- `actions/app-config-read` logs in with `azure/login` (OIDC) directly
  instead of SHA-pinning `actions/azure-oidc-login`. Nested third-party
  pins are recorded in a generated `# BEGIN generated-nested-pins` block.
- Documented that `pages-build.yml` inputs `app_config` and
  `app_config_key_prefixes` are unused and will be removed in the next
  major. App Configuration builds stay on `pages-build-app-config.yml`.
- `scripts/apply-public-input-overrides.sh` writes `GITHUB_ENV` with a
  random heredoc delimiter so a newline in an input cannot inject extra
  variables.
- Added `actions/app-config-read`, reusable `config-read.yml`, and
  `pages-build-app-config.yml` for public Azure App Configuration reads.
  `pages-build.yml` stays `contents: read` only (existing `@v1` callers need
  no permission change). App Configuration builds call
  `pages-build-app-config.yml` with `id-token: write`. Reusable workflows
  check out this repo at `job.workflow_sha` into `.github-workflows-src`
  because `./actions/...` resolves against the caller workspace.
- Documented the shared workflow contract, area docs, contract lint, `self-test`
  fixture calls, `actions.lock`, and Dependabot.
- Renamed the release workflow to `self-release`.

Releases are annotated `v1.x.y` tags with a floating `v1`. See
[`docs/versioning.md`](docs/versioning.md).
