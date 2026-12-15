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
  # The same verdict on Python < 3.11, which has no tomllib.
  got=0
  python3 -I -c 'import runpy, sys; sys.modules["tomllib"] = None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")' \
    "$CHECK" "$TMP/$name/$file" >/dev/null 2>&1 || got=$?
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $name ($file) without tomllib: exit $got, want $want"
    fails=1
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
case_ 0 mise-inline mise.toml '[tools]\nnode = { version = "22", postinstall = "x" }\n'
case_ 0 mise-single-quote mise.toml "[tools]\nnode = '22' # LTS\n"
case_ 0 mise-number mise.toml '[tools]\nnode = 22\n'
case_ 0 mise-after-other-section mise.toml '[env]\nnode = ""\n[tools]\npnpm = "10"\nnode = "lts"\n'
case_ 0 mise-quoted-key mise.toml '[tools]\n"node" = "22"\n'
case_ 1 mise-zero mise.toml '[tools]\nnode = 0\n'
case_ 1 mise-table-empty mise.toml '[tools.node]\nversion = ""\n'
case_ 1 mise-table-no-version mise.toml '[tools.node]\npostinstall = "x"\n'
case_ 1 mise-inline-empty mise.toml '[tools]\nnode = { version = "" }\n'
case_ 1 mise-array mise.toml '[tools]\nnode = ["22", "20"]\n'
case_ 0 mise-dotted-version mise.toml '[tools]\nnode.version = "22"\n'
case_ 1 mise-dotted-version-empty mise.toml '[tools]\nnode.version = ""\n'
case_ 0 mise-top-level-dotted mise.toml 'tools.node = "22"\n'
case_ 1 mise-top-level-dotted-empty mise.toml 'tools.node = ""\n'
case_ 0 mise-quoted-table mise.toml '[ "tools" . node ]\nversion = "22"\n'
case_ 0 mise-triple-quoted mise.toml '[tools]\nnode = """22"""\n'
case_ 0 mise-node-in-array-table mise.toml '[tools]\npnpm = "10"\nnode = "22"\n[[tasks]]\nnode = ""\n'
case_ 1 mise-empty-then-array-table mise.toml '[tools]\nnode = ""\n[[tasks]]\nnode = "22"\n'
case_ 1 mise-inline-version-in-string mise.toml '[tools]\nnode = { postinstall = "x, version = 22", version = "" }\n'
case_ 0 mise-inline-version-after-string mise.toml '[tools]\nnode = { postinstall = "x, y", version = "22" }\n'
case_ 1 mise-escaped-space mise.toml '[tools]\nnode = "\\u0020"\n'
case_ 1 mise-dotted-escaped-space mise.toml '[tools]\nnode.version = "\\t"\n'
case_ 1 mise-inline-escaped-space mise.toml '[tools]\nnode = { version = "\\u0020" }\n'
case_ 0 mise-escaped-version mise.toml '[tools]\nnode = "\\u0032\\u0032"\n'
case_ 0 mise-literal-backslash mise.toml "[tools]\nnode = '\\\\u0020'\n"
case_ 1 mise-hex-zero mise.toml '[tools]\nnode = 0x0\n'
case_ 1 mise-octal-zero mise.toml '[tools]\nnode = 0o0\n'
case_ 1 mise-binary-zero mise.toml '[tools]\nnode = 0b0\n'
case_ 0 mise-hex-nonzero mise.toml '[tools]\nnode = 0x16\n'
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
