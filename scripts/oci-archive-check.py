#!/usr/bin/env python3
"""Check a single-platform OCI image archive written by `buildx --output type=oci`.

  python3 -I oci-archive-check.py ARCHIVE --arch arm64 --revision SHA [--secret-env NAME]

- the image config architecture equals --arch (FR-IMG-01);
- the org.opencontainers.image.revision label equals --revision;
- the value of env var NAME (the build read token) appears in no blob: no layer,
  no config, no history (FR-IMG-02). Layers are walked file by file, and gzip,
  tar and zip files inside them are opened (a .tgz, an npm pack). The value is
  also searched base64-encoded at every byte offset (_auth=base64(user:token)).
  zstd content fails closed. The value itself is never printed.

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

LABEL = "org.opencontainers.image.revision"
CHUNK = 1 << 20
MAX_DEPTH = 4
MAX_MEMBER = 256 << 20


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
    """The raw value plus its base64 text at every byte offset.

    A token is often base64-encoded together with other text, for example
    _auth=base64("user:" + token) in an .npmrc. Its base64 then depends on
    where it starts modulo 3, so search the part of each of the three
    encodings that depends on the token alone (no edge characters)."""
    needles = [value]
    for offset in range(3):
        encoded = base64.b64encode(b"\0" * offset + value)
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


def scan_bytes(data, needles, depth=0):
    """Raw bytes, then nested gzip, xz, bzip2, tar and zip content (a .tgz,
    an npm pack, a jar, a .tar.xz). zstd cannot be read with the standard
    library, so it fails closed."""
    if contains(data, needles):
        return True
    if depth >= MAX_DEPTH:
        return False
    if data[:2] == b"\x1f\x8b":
        try:
            return scan_bytes(gzip.decompress(data), needles, depth + 1)
        except (OSError, EOFError) as exc:
            raise Unscannable(f"corrupt gzip content ({exc})") from exc
    if data[:6] == b"\xfd7zXZ\x00":
        try:
            return scan_bytes(lzma.decompress(data), needles, depth + 1)
        except lzma.LZMAError as exc:
            raise Unscannable(f"corrupt xz content ({exc})") from exc
    if data[:3] == b"BZh":
        try:
            return scan_bytes(bz2.decompress(data), needles, depth + 1)
        except (OSError, ValueError):
            pass  # "BZh" text that is not bzip2: raw bytes were scanned above
    if data[:4] == b"\x28\xb5\x2f\xfd":
        raise Unscannable("zstd content")
    if data[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                return any(scan_bytes(archive.read(info), needles, depth + 1)
                           for info in archive.infolist() if not info.is_dir())
        except zipfile.BadZipFile:
            return False
    if len(data) > 512 and data[257:262] == b"ustar":
        return scan_tar(io.BytesIO(data), needles, depth + 1)
    return False


def scan_tar(fileobj, needles, depth):
    with tarfile.open(fileobj=fileobj, mode="r|") as archive:
        for member in archive:
            if not member.isfile():
                continue
            handle = archive.extractfile(member)
            if handle is None:
                continue
            if member.size > MAX_MEMBER:
                if stream_contains(handle, needles):
                    return True
                continue
            if scan_bytes(handle.read(), needles, depth):
                return True
    return False


def blob_contains(raw_handle, needles):
    """A blob is the config, a manifest or a (gzip) layer tar."""
    head = raw_handle.read(512)
    stream = io.BufferedReader(_Prefixed(head, raw_handle))
    if head[:4] == b"\x28\xb5\x2f\xfd":
        raise Unscannable("zstd-compressed layer")
    if head[:2] == b"\x1f\x8b":
        with gzip.GzipFile(fileobj=stream) as unzipped:
            inner = unzipped.read(512)
            inner_stream = io.BufferedReader(_Prefixed(inner, unzipped))
            if len(inner) > 262 and inner[257:262] == b"ustar":
                return scan_tar(inner_stream, needles, 1)
            return stream_contains(inner_stream, needles)
    if len(head) > 262 and head[257:262] == b"ustar":
        return scan_tar(stream, needles, 1)
    return stream_contains(stream, needles)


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
