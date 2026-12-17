#!/usr/bin/env python3
"""Check a single-platform OCI image archive written by `buildx --output type=oci`.

  python3 -I oci-archive-check.py ARCHIVE --arch arm64 --revision SHA [--secret-env NAME]

- the image config architecture equals --arch (FR-IMG-01);
- the org.opencontainers.image.revision label equals --revision;
- the value of env var NAME (the build read token) appears in no blob: no layer,
  no config, no history (FR-IMG-02). Layers are streamed file by file, and
  gzip, xz, bzip2, tar and zip files inside them are opened (a .tgz, an npm
  pack, a jar). The value is searched as given and whitespace-stripped, and
  base64-encoded at every byte offset (_auth=base64(user:token)). zstd
  content, nesting past MAX_DEPTH and more than MAX_EXPANDED of unpacked
  bytes fail closed. The value itself is never printed.

Exit 1 with ::error:: lines on any failure. Standard library only.
"""
import argparse
import base64
import bz2
import gzip
import io
import json
import lzma
import os
import sys
import tarfile
import zipfile
import zlib

LABEL = "org.opencontainers.image.revision"
CHUNK = 1 << 20
MAX_DEPTH = 8
MAX_ZIP = 64 << 20
MAX_EXPANDED = 32 << 30


def fail(message):
    print(f"::error::{message}", file=sys.stderr)
    return 1


def blob_path(digest):
    algo, _, hexpart = digest.partition(":")
    return f"blobs/{algo}/{hexpart}"


def read_member(archive, name):
    member = archive.getmember(name)
    handle = archive.extractfile(member)
    if handle is None:
        raise KeyError(name)
    return handle.read()


def secret_needles(value):
    """The raw value plus its base64 text at every byte offset, for the value
    as given and with surrounding whitespace stripped (a secret saved with a
    trailing newline is usually written without it, e.g. via $(cat ...)).

    A token is often base64-encoded together with other text, for example
    _auth=base64("user:" + token) in an .npmrc. Its base64 then depends on
    where it starts modulo 3, so search the part of each of the three
    encodings that depends on the token alone (no edge characters)."""
    needles = []
    for raw in dict.fromkeys([value, value.strip()]):
        if not raw:
            continue
        needles.append(raw)
        for offset in range(3):
            encoded = base64.b64encode(b"\0" * offset + raw)
            start = (offset * 8 + 5) // 6
            stable = encoded[start : len(encoded) - 4]
            if len(stable) >= 8:
                needles.append(stable)
    return needles


def contains(data, needles):
    return any(n in data for n in needles)


def stream_contains(stream, needles):
    """True if any needle occurs in the stream, across chunk boundaries."""
    keep = max(len(n) for n in needles) - 1
    tail = b""
    while True:
        chunk = stream.read(CHUNK)
        if not chunk:
            return False
        window = tail + chunk
        if contains(window, needles):
            return True
        tail = window[-keep:] if keep > 0 else b""


class Unscannable(Exception):
    pass


CORRUPT = (OSError, EOFError, ValueError, zlib.error, lzma.LZMAError,
           tarfile.TarError, zipfile.BadZipFile)


def warn(message):
    print(f"::warning::{message}", file=sys.stderr)


def read_head(stream, size=512):
    head = b""
    while len(head) < size:
        chunk = stream.read(size - len(head))
        if not chunk:
            break
        head += chunk
    return head


def sniff(head):
    if head[:2] == b"\x1f\x8b":
        return "gzip"
    if head[:6] == b"\xfd7zXZ\x00":
        return "xz"
    if head[:3] == b"BZh" and head[3:4] in b"123456789" and head[4:10] == b"1AY&SY":
        return "bzip2"
    if head[:4] == b"\x28\xb5\x2f\xfd":
        return "zstd"
    if head[:4] == b"PK\x03\x04":
        return "zip"
    if len(head) > 262 and head[257:262] == b"ustar":
        return "tar"
    return None


def scan_stream(raw, needles, depth=0, strict=False):
    """Stream one file: plain bytes are searched as they are; gzip, xz,
    bzip2, tar and zip content (a .tgz, an npm pack, a jar, a .tar.xz) is
    opened and searched, streamed so a large or highly compressed file does
    not fill memory. zstd and content nested more than MAX_DEPTH levels
    deep fail closed. Corrupt nested content is searched as far as it
    decodes, with a warning; with strict (an image layer) it fails."""
    head = read_head(raw)
    stream = io.BufferedReader(_Prefixed(head, raw), CHUNK)
    kind = sniff(head)
    if kind is None:
        return stream_contains(stream, needles)
    if kind == "zstd":
        raise Unscannable("zstd content")
    if depth >= MAX_DEPTH:
        raise Unscannable(f"{kind} content nested more than {MAX_DEPTH} levels deep")
    try:
        if kind == "gzip":
            return scan_stream(_Counted(gzip.GzipFile(fileobj=stream)), needles, depth + 1)
        if kind == "xz":
            return scan_stream(_Counted(lzma.LZMAFile(stream)), needles, depth + 1)
        if kind == "bzip2":
            return scan_stream(_Counted(bz2.BZ2File(stream)), needles, depth + 1)
        if kind == "tar":
            return scan_tar(stream, needles, depth + 1)
        return scan_zip(stream, needles, depth + 1)
    except CORRUPT as exc:
        if strict:
            raise Unscannable(f"corrupt {kind} content ({exc})") from exc
        warn(f"corrupt {kind} content in a layer was searched only as far as it decodes ({exc})")
        return False


def scan_tar(stream, needles, depth):
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            if not member.isfile():
                continue
            handle = archive.extractfile(member)
            if handle is not None and scan_stream(handle, needles, depth):
                return True
    return False


def scan_zip(stream, needles, depth):
    """A zip needs random access, so it is read into memory (MAX_ZIP at most)."""
    data = stream.read(MAX_ZIP + 1)
    if len(data) > MAX_ZIP:
        raise Unscannable(f"zip content larger than {MAX_ZIP >> 20} MiB")
    if contains(data, needles):
        return True
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            if info.flag_bits & 0x1:
                warn(f"encrypted zip member {info.filename!r} was not opened")
                continue
            try:
                with archive.open(info) as member:
                    if scan_stream(_Counted(member), needles, depth):
                        return True
            except NotImplementedError as exc:
                raise Unscannable(f"zip member {info.filename!r}: {exc}") from exc
    return False


def blob_contains(raw_handle, needles):
    """A blob is the config, a manifest or a (gzip) layer tar."""
    return scan_stream(raw_handle, needles, strict=True)


class _Prefixed(io.RawIOBase):
    def __init__(self, prefix, handle):
        self._prefix = prefix
        self._handle = handle

    def readable(self):
        return True

    def readinto(self, buffer):
        if self._prefix:
            n = min(len(buffer), len(self._prefix))
            buffer[:n] = self._prefix[:n]
            self._prefix = self._prefix[n:]
            return n
        data = self._handle.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)


class _Counted(io.RawIOBase):
    """Decompressed bytes count against MAX_EXPANDED for the whole image, so
    a decompression bomb fails closed instead of running for hours."""
    total = 0

    def __init__(self, handle):
        self._handle = handle

    def readable(self):
        return True

    def readinto(self, buffer):
        data = self._handle.read(len(buffer))
        _Counted.total += len(data)
        if _Counted.total > MAX_EXPANDED:
            raise Unscannable(f"the image expands past {MAX_EXPANDED >> 30} GiB when unpacked")
        buffer[: len(data)] = data
        return len(data)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("archive")
    parser.add_argument("--arch", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--secret-env", default="")
    args = parser.parse_args(argv)

    errors = 0
    with tarfile.open(args.archive) as archive:
        index = json.loads(read_member(archive, "index.json"))
        manifests = index.get("manifests") or []
        if len(manifests) != 1:
            return fail(f"expected one manifest in index.json, found {len(manifests)} (build with --provenance=false --sbom=false)")
        manifest = json.loads(read_member(archive, blob_path(manifests[0]["digest"])))
        if "config" not in manifest:
            return fail("the image is a multi-platform index; build exactly one platform")
        config = json.loads(read_member(archive, blob_path(manifest["config"]["digest"])))

        arch = config.get("architecture")
        if arch != args.arch:
            errors += fail(f"image architecture is {arch}, expected {args.arch}")
        else:
            print(f"OK architecture {arch}")
        labels = (config.get("config") or {}).get("Labels") or {}
        revision = labels.get(LABEL)
        if revision != args.revision:
            errors += fail(f"{LABEL} is {revision!r}, expected {args.revision}")
        else:
            print(f"OK {LABEL} {revision}")

        secret = os.environ.get(args.secret_env, "") if args.secret_env else ""
        if args.secret_env and not secret:
            print(f"No value in {args.secret_env}; secret scan skipped.")
        elif secret:
            needles = secret_needles(secret.encode())
            leaked = []
            for member in archive.getmembers():
                if not member.isfile() or not member.name.startswith("blobs/"):
                    continue
                handle = archive.extractfile(member)
                if handle is None:
                    continue
                try:
                    if blob_contains(handle, needles):
                        leaked.append(member.name)
                except Unscannable as exc:
                    errors += fail(f"{member.name}: cannot scan for the build secret: {exc}")
            if leaked:
                errors += fail(f"the build secret appears in {len(leaked)} blob(s): {', '.join(leaked)}")
            else:
                print(f"OK build secret found in none of the image blobs ({args.secret_env})")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
