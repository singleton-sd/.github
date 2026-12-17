#!/usr/bin/env bash
# Tests for scripts/oci-archive-check.py on synthetic OCI archives (FR-IMG-01/02).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/scripts/oci-archive-check.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SHA=0123456789abcdef0123456789abcdef01234567

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# make_archive OUT ARCH REVISION LAYER_TEXT [index-manifests]
make_archive() {
  python3 -I - "$@" <<'PY'
import bz2, gzip, hashlib, io, json, lzma, sys, tarfile, zipfile
import base64
out, arch, revision, layer_text = sys.argv[1:5]
manifests_count = int(sys.argv[5]) if len(sys.argv) > 5 else 1
kind = sys.argv[6] if len(sys.argv) > 6 else "text"
blobs = {}
def add(data):
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    blobs[digest] = data
    return digest
def tar_of(name, payload):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        info = tarfile.TarInfo(name); info.size = len(payload)
        t.addfile(info, io.BytesIO(payload))
    return buf.getvalue()
payload = layer_text.encode()
if kind == "b64-user":
    payload = b"_auth=" + base64.b64encode(b"x:" + payload) + b"\n"
if kind == "nested-tgz":
    payload = gzip.compress(tar_of("package/.npmrc", b"//npm.pkg.github.com/:_authToken=" + payload))
if kind == "nested-xz":
    payload = lzma.compress(tar_of("cache/.npmrc", b"_authToken=" + payload))
if kind == "nested-bz2":
    payload = bz2.compress(b"_authToken=" + payload)
if kind == "zip":
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("lib/.npmrc", b"_authToken=" + payload)
    payload = zbuf.getvalue()
if kind == "bzh-text":
    payload = b"BZh9 is not bzip2 " + payload
if kind == "corrupt-gz":
    payload = b"\x1f\x8b\x08\x00" + b"not deflate data " * 64
if kind == "deep":
    for _ in range(9):
        payload = gzip.compress(payload)
layer_bytes = gzip.compress(tar_of("app/file.bin", payload))
if kind == "corrupt-layer":
    layer_bytes = b"\x1f\x8b\x08\x00" + b"not deflate data " * 64
if kind == "zstd":
    layer_bytes = b"\x28\xb5\x2f\xfd" + b"\0" * 64
layer = add(layer_bytes)
config = add(json.dumps({"architecture": arch, "os": "linux",
    "config": {"Labels": {"org.opencontainers.image.revision": revision}}}).encode())
manifest = add(json.dumps({"schemaVersion": 2, "config": {"digest": config},
    "layers": [{"digest": layer}]}).encode())
index = {"schemaVersion": 2, "manifests": [{"digest": manifest}] * manifests_count}
with tarfile.open(out, "w") as t:
    for name, data in [("index.json", json.dumps(index).encode()), ("oci-layout", b"{}")] + [
        ("blobs/sha256/" + d.split(":")[1], b) for d, b in blobs.items()]:
        info = tarfile.TarInfo(name); info.size = len(data)
        t.addfile(info, io.BytesIO(data))
PY
}

expect() {
  local want="$1" needle="$2"
  shift 2
  local out code
  set +e
  out="$("$@" 2>&1)"
  code=$?
  set -e
  if [ "$want" = ok ] && [ "$code" -ne 0 ]; then fail "expected success: $out"; fi
  if [ "$want" = fail ] && [ "$code" -eq 0 ]; then fail "expected failure: $out"; fi
  case "$out" in
    *"$needle"*) echo "OK $want: $needle" ;;
    *) fail "expected '$needle' in: $out" ;;
  esac
  case "$out" in
    *s3cr3t-token-value*) fail "the secret value was printed" ;;
  esac
}

make_archive "$TMP/good.tar" arm64 "$SHA" "hello"
expect ok "build secret found in none" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/good.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN
expect ok "secret scan skipped" python3 -I "$CHECK" "$TMP/good.tar" --arch arm64 --revision "$SHA" --secret-env UNSET_VAR

make_archive "$TMP/amd.tar" amd64 "$SHA" "hello"
expect fail "architecture is amd64" python3 -I "$CHECK" "$TMP/amd.tar" --arch arm64 --revision "$SHA"

make_archive "$TMP/rev.tar" arm64 "deadbeef" "hello"
expect fail "org.opencontainers.image.revision is 'deadbeef'" python3 -I "$CHECK" "$TMP/rev.tar" --arch arm64 --revision "$SHA"

make_archive "$TMP/leak.tar" arm64 "$SHA" "npm token s3cr3t-token-value baked in"
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/leak.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

b64="$(printf '%s' s3cr3t-token-value | base64)"
make_archive "$TMP/leak64.tar" arm64 "$SHA" "auth=${b64}"
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/leak64.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/user64.tar" arm64 "$SHA" "s3cr3t-token-value" 1 b64-user
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/user64.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/nested.tar" arm64 "$SHA" "s3cr3t-token-value" 1 nested-tgz
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/nested.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/nested-xz.tar" arm64 "$SHA" "s3cr3t-token-value" 1 nested-xz
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/nested-xz.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/nested-bz2.tar" arm64 "$SHA" "s3cr3t-token-value" 1 nested-bz2
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/nested-bz2.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

expect fail "build secret appears in 1 blob" env TOKEN=$'s3cr3t-token-value\n' python3 -I "$CHECK" "$TMP/leak.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/zip.tar" arm64 "$SHA" "s3cr3t-token-value" 1 zip
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/zip.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/bzh.tar" arm64 "$SHA" "s3cr3t-token-value" 1 bzh-text
expect fail "build secret appears in 1 blob" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/bzh.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/corrupt-gz.tar" arm64 "$SHA" "x" 1 corrupt-gz
expect ok "corrupt gzip content in a layer" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/corrupt-gz.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/corrupt-layer.tar" arm64 "$SHA" "x" 1 corrupt-layer
expect fail "cannot scan for the build secret: corrupt gzip" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/corrupt-layer.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/deep.tar" arm64 "$SHA" "hello" 1 deep
expect fail "nested more than 8 levels deep" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/deep.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/zstd.tar" arm64 "$SHA" "x" 1 zstd
expect fail "cannot scan for the build secret: zstd" env TOKEN=s3cr3t-token-value python3 -I "$CHECK" "$TMP/zstd.tar" --arch arm64 --revision "$SHA" --secret-env TOKEN

make_archive "$TMP/multi.tar" arm64 "$SHA" "hello" 2
expect fail "expected one manifest" python3 -I "$CHECK" "$TMP/multi.tar" --arch arm64 --revision "$SHA"
echo "oci-archive-check tests passed"
