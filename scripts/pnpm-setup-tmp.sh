#!/usr/bin/env bash
# Empty TMPDIR for pnpm/action-setup (.github#474).
# pnpm self-update starts the new pnpm under os.tmpdir(); pnpm then searches
# upward for a project or workspace and runs .pnpmfile.cjs it finds. An empty
# package.json and pnpm-workspace.yaml here stop that search, so a leftover
# /tmp/.pnpmfile.cjs is not run. Callers that cannot reach this file (Pages
# build jobs have no helper checkout) keep an inline copy of the BEGIN/END
# block; scripts/pnpm-setup-tmp.test.sh checks they match.
set -euo pipefail
# BEGIN pnpm-setup-tmp
dir="${RUNNER_TEMP}/pnpm-setup-tmp"
rm -rf "${dir}"
mkdir -p "${dir}"
echo '{}' > "${dir}/package.json"
echo 'packages: []' > "${dir}/pnpm-workspace.yaml"
# END pnpm-setup-tmp
