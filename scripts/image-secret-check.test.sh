#!/usr/bin/env bash
# Tests the inline image-secret-check block in app-verify.yml (#38): the
# node_auth_token value must be in no layer or config of the saved image.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
wf="$root/.github/workflows/app-verify.yml"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# All four jobs (verify, verify-redis, verify-postgres,
# verify-postgres-redis) must carry the same block.
awk '/# BEGIN image-secret-check/{n++; on=1; next} /# END image-secret-check/{on=0} on{print > ("'"$tmp"'/block" n)}' "$wf"
for n in 1 2 3 4; do
  [ -f "$tmp/block$n" ] || { echo "FAIL expected four image-secret-check blocks"; exit 1; }
done
[ ! -f "$tmp/block5" ] || { echo "FAIL expected exactly four image-secret-check blocks"; exit 1; }
for n in 2 3 4; do
  cmp -s "$tmp/block1" "$tmp/block$n" || { echo "FAIL block $n differs from the verify job's"; exit 1; }
done
# Strip the run: block indentation (10 spaces).
sed 's/^          //' "$tmp/block1" > "$tmp/check.sh"

token="ghs_fixtureTokenValue0123456789"

make_image() { # $1 out tar, $2 layer file content, $3 gzip|plain|zstd|zstd-bad
  local dir="$tmp/img.$RANDOM"; mkdir -p "$dir/layer"
  printf '%s' "$2" > "$dir/layer/file.txt"
  tar -C "$dir/layer" -cf "$dir/layer.tar" file.txt
  case "$3" in
    gzip) gzip -c "$dir/layer.tar" > "$dir/blob" ;;
    plain) cp "$dir/layer.tar" "$dir/blob" ;;
    zstd) zstd -q -c "$dir/layer.tar" > "$dir/blob" ;;
    zstd-bad) printf '\x28\xb5\x2f\xfdrest' > "$dir/blob" ;;
  esac
  printf '{"config":"none"}' > "$dir/config.json"
  tar -C "$dir" -cf "$1" blob config.json
}

run_check() { # $1 tar; prints output, returns status
  NODE_AUTH_TOKEN="$token" saved="$1" bash "$tmp/check.sh" 2>&1
}

pass=0
expect() { # $1 name, $2 want ok|fail, $3 tar, $4 message fragment (fail)
  local out code
  set +e; out="$(run_check "$3")"; code=$?; set -e
  if [ "$2" = ok ] && [ "$code" -eq 0 ]; then pass=$((pass+1)); return; fi
  if [ "$2" = fail ] && [ "$code" -ne 0 ] && [[ "$out" == *"$4"* ]]; then
    if [[ "$out" == *"$token"* ]]; then echo "FAIL $1: token printed"; exit 1; fi
    pass=$((pass+1)); return
  fi
  echo "FAIL $1 (code $code): $out"; exit 1
}

make_image "$tmp/clean-gz.tar" "hello" gzip
make_image "$tmp/clean.tar" "hello" plain
make_image "$tmp/leak-gz.tar" "x${token}y" gzip
make_image "$tmp/leak.tar" "x${token}y" plain
make_image "$tmp/clean-zstd.tar" "hello" zstd
make_image "$tmp/leak-zstd.tar" "x${token}y" zstd
make_image "$tmp/zstd-bad.tar" "" zstd-bad

expect clean-gzip ok "$tmp/clean-gz.tar"
expect clean-plain ok "$tmp/clean.tar"
expect leak-gzip fail "$tmp/leak-gz.tar" "node_auth_token value found in blob"
expect leak-plain fail "$tmp/leak.tar" "node_auth_token value found in blob"
# zstd blobs (containerd image store) are streamed through the zstd CLI.
expect clean-zstd ok "$tmp/clean-zstd.tar"
expect leak-zstd fail "$tmp/leak-zstd.tar" "node_auth_token value found in blob"
expect zstd-corrupt fail "$tmp/zstd-bad.tar" "cannot inspect zstd blob"

# Token in the image config (e.g. passed as a build arg).
d="$tmp/cfg"; mkdir -p "$d"; printf '{"env":["T=%s"]}' "$token" > "$d/config.json"
tar -C "$d" -cf "$tmp/leak-cfg.tar" config.json
expect leak-config fail "$tmp/leak-cfg.tar" "node_auth_token value found in config.json"

# Token stored base64-encoded, as in an .npmrc _auth line ("user:token"),
# at each byte offset.
for user in u us usr; do
  auth="$(printf '%s:%s' "$user" "$token" | base64 -w0)"
  make_image "$tmp/leak-b64-$user.tar" "_auth=${auth}" gzip
  expect "leak-base64-$user" fail "$tmp/leak-b64-$user.tar" "node_auth_token value found in blob"
done

# Token saved with a trailing newline, written to the image without it.
run_check_nl() { NODE_AUTH_TOKEN="$token"$'\n' saved="$1" bash "$tmp/check.sh" 2>&1; }
make_image "$tmp/leak-nl.tar" "_authToken=${token}" gzip
set +e; out="$(run_check_nl "$tmp/leak-nl.tar")"; code=$?; set -e
[ "$code" -ne 0 ] && [[ "$out" == *"node_auth_token value found in blob"* ]] || { echo "FAIL trailing-newline token not found: $out"; exit 1; }
pass=$((pass+1))

# A match split across the 1 MiB read boundary (the layer tar header is 512 bytes).
pad="$(head -c $(( (1 << 20) - 512 - 10 )) /dev/zero | tr '\0' 'a')"
make_image "$tmp/leak-boundary.tar" "${pad}${token}" plain
expect leak-boundary fail "$tmp/leak-boundary.tar" "node_auth_token value found in blob"

echo "OK image-secret-check: $pass cases"
