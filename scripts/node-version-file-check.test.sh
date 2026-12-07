#!/usr/bin/env bash
# Tests for scripts/node-version-file-check.py.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/scripts/node-version-file-check.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

case_() {
  local want="$1" name="$2" file="$3" content="$4" got=0
  mkdir -p "$TMP/$name"
  printf '%b' "$content" > "$TMP/$name/$file"
  python3 -I "$CHECK" "$TMP/$name/$file" >/dev/null 2>&1 || got=$?
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $name ($file): exit $got, want $want"
    fails=1
  else
    echo "ok $name"
  fi
}

case_ 0 major .nvmrc '24\n'
case_ 0 full-v .nvmrc 'v24.1.0'
case_ 0 lts .nvmrc 'lts/*\n'
case_ 0 range .nvmrc '>=20 <23\n'
case_ 0 comment-first .nvmrc '# pinned\n\n22\n'
case_ 0 crlf .node-version '22\r\n'
case_ 0 tool-versions .tool-versions 'pnpm 10.0.0\nnodejs 22.1.0\n'
case_ 0 tool-versions-node .tool-versions 'node 22\n'
case_ 0 engines package.json '{"engines":{"node":">=20"}}'
case_ 0 volta package.json '{"volta":{"node":"22.1.0"}}'
case_ 0 dev-engines package.json '{"devEngines":{"runtime":{"name":"node","version":"^22"}}}'
case_ 0 dev-engines-list package.json '{"devEngines":{"runtime":[{"name":"bun"},{"name":"node","version":"22"}]}}'
case_ 0 dev-engines-case package.json '{"devEngines":{"runtime":{"name":"Node","version":"22"}}}'
case_ 0 json-any-name .nvmrc '{"engines":{"node":"22"}}'
case_ 0 mise mise.toml '[tools]\nnode = "22"\n'
case_ 0 mise-table mise.toml '[tools.node]\nversion = "22"\n'
case_ 0 toml-without-tools .nvmrc 'a = 1\n'
case_ 1 empty .nvmrc ''
case_ 0 engines-number package.json '{"engines":{"node":22}}'
case_ 0 plain-json-number .nvmrc '22'
case_ 1 volta-extends-with-node package.json '{"volta":{"extends":"../x/package.json"},"devEngines":{"runtime":{"name":"node","version":"22"}}}'
case_ 1 json-array-nvmrc .nvmrc '[]'
case_ 1 engines-zero package.json '{"engines":{"node":0}}'
case_ 1 volta-extends package.json '{"volta":{"extends":"../../../outside/package.json"}}'
case_ 1 mise-empty mise.toml '[tools]\nnode = ""\n'
case_ 1 json-file-without-node .nvmrc '{"name":"x"}'
case_ 1 blank .nvmrc '\n  \n'
case_ 1 comments-only .nvmrc '# pinned in CI\n'
case_ 1 tool-versions-no-node .tool-versions 'pnpm 10.0.0\n'
case_ 1 no-node-entry package.json '{"name":"x","packageManager":"pnpm@10.0.0"}'
case_ 1 empty-engines package.json '{"engines":{"node":"  "}}'
case_ 1 bad-json package.json '{not json'
case_ 1 json-array package.json '[]'
case_ 1 dev-engines-other package.json '{"devEngines":{"runtime":{"name":"bun","version":"1"}}}'

got=0
python3 -I "$CHECK" "$TMP/missing" >/dev/null 2>&1 || got=$?
if [ "$got" -eq 1 ]; then
  echo "ok missing file"
else
  echo "FAIL missing file: exit $got"
  fails=1
fi
printf 'SECRET-CONTENT\n' > "$TMP/s.nvmrc"
out="$(python3 -I "$CHECK" "$TMP/s.nvmrc" 2>&1 || true)"
case "$out" in *SECRET*) echo "FAIL file content was printed"; fails=1 ;; *) echo "ok content not printed" ;; esac

[ "$fails" -eq 0 ] || exit 1
echo "node-version-file-check: all cases passed"
