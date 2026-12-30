#!/usr/bin/env bash
# Guard for actions/npm-publish. No tokens. Caller needs id-token: write.
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so a message is one line.
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

if [ -n "${NODE_AUTH_TOKEN:-}" ]; then
  fail "NODE_AUTH_TOKEN is set. This action uses npm Trusted Publishing (OIDC). Do not pass or export NODE_AUTH_TOKEN or NPM_TOKEN."
fi
if [ -n "${NPM_TOKEN:-}" ]; then
  fail "NPM_TOKEN is set. This action uses npm Trusted Publishing (OIDC). Do not pass or export NODE_AUTH_TOKEN or NPM_TOKEN."
fi
if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then
  fail "ACTIONS_ID_TOKEN_REQUEST_URL is empty. Grant permissions: id-token: write on the caller job so npm Trusted Publishing can mint an OIDC token."
fi

join_pkg_dir() {
  local work="${1:-.}" pkg="${2:-.}"
  work="${work%/}"
  pkg="${pkg%/}"
  if [ -z "$work" ]; then
    work="."
  fi
  if [ -z "$pkg" ]; then
    pkg="."
  fi
  if [ "$pkg" = "." ]; then
    printf '%s\n' "$work"
    return
  fi
  if [ "$work" = "." ]; then
    printf '%s\n' "$pkg"
    return
  fi
  printf '%s/%s\n' "$work" "$pkg"
}

WORKDIR="${WORKING_DIRECTORY:-.}"
PKGDIR="${PACKAGE_DIR:-.}"
RESOLVED="$(join_pkg_dir "$WORKDIR" "$PKGDIR")"

# The path goes into log messages and to GITHUB_OUTPUT one per line
# (.github#91): refuse any control character, which could end a line and
# add a forged output or workflow command.
if [[ "$RESOLVED" == *[[:cntrl:]]* ]]; then
  fail "working_directory/package_dir contains a control character (such as a newline); refusing to publish."
fi

if [ ! -d "$RESOLVED" ]; then
  fail "package directory ${RESOLVED} does not exist."
fi

PKG="${RESOLVED}/package.json"
if [ ! -f "$PKG" ]; then
  fail "package.json not found in ${RESOLVED}."
fi

errfile="$(mktemp)"
meta=""
set +e
meta="$(python3 -I -c '
import json, re, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    data = json.load(handle)
if not isinstance(data, dict):
    sys.stderr.write("package.json must be a JSON object\n")
    sys.exit(2)
if data.get("private") is True:
    sys.stderr.write("package.json has private: true; refusing to publish\n")
    sys.exit(3)
# npm takes these from package.json whatever its flags say (.github#464; the
# same list as checkPublishFields in lib-publish-verify.mjs, which its test
# compares).
for key in ("tag", "dist", "deprecated"):
    if key in data:
        sys.stderr.write("package.json has a top-level \"%s\", which npm would use to publish: remove it\n" % key)
        sys.exit(2)
name = data.get("name")
version = data.get("version")
if not isinstance(name, str) or not name.strip():
    sys.stderr.write("package.json is missing a non-empty name\n")
    sys.exit(2)
if not isinstance(version, str) or not version.strip():
    sys.stderr.write("package.json is missing a non-empty version\n")
    sys.exit(2)
# .github#91: name and version reach GITHUB_OUTPUT and npm as one line
# each, so refuse anything that is not a valid npm name or semver version
# rather than trimming it. Values are shown escaped, never raw.
def bad(value):
    return any(ord(c) < 32 or ord(c) == 127 for c in value)
if bad(name):
    sys.stderr.write("package.json name %s contains a control character (such as a newline)\n" % json.dumps(name))
    sys.exit(2)
if bad(version):
    sys.stderr.write("package.json version %s contains a control character (such as a newline)\n" % json.dumps(version))
    sys.exit(2)
# npm rules (validate-npm-package-name, new packages): at most 214
# characters, lowercase, URL-safe, optional @scope/, no leading . or _.
NAME = re.compile(r"(?:@[a-z0-9~-][a-z0-9._~-]*/)?[a-z0-9~-][a-z0-9._~-]*")
if len(name) > 214 or not NAME.fullmatch(name):
    sys.stderr.write("package.json name %s is not a valid npm package name (lowercase, URL-safe, optional @scope/, at most 214 characters)\n" % json.dumps(name))
    sys.exit(2)
# semver 2.0.0 (semver.org), no leading v and no surrounding spaces.
NUM = r"(?:0|[1-9][0-9]*)"
PRE = r"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
SEMVER = re.compile(NUM + r"\." + NUM + r"\." + NUM + r"(?:-" + PRE + r"(?:\." + PRE + r")*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
if len(version) > 256 or not SEMVER.fullmatch(version):
    sys.stderr.write("package.json version %s is not a valid semver version (for example 1.2.3 or 1.2.3-rc.1)\n" % json.dumps(version))
    sys.exit(2)
sys.stdout.write(name + "\n" + version + "\n")
' "$PKG" 2>"$errfile")"
status=$?
set -e
err="$(tr '\n' ' ' < "$errfile" | sed 's/[[:space:]]*$//')"
rm -f "$errfile"
if [ "$status" -eq 3 ]; then
  fail "${err:-package.json has private: true; refusing to publish.}"
fi
if [ "$status" -ne 0 ]; then
  fail "${err:-Could not read name and version from ${PKG}.}"
fi

name="$(printf '%s\n' "$meta" | sed -n '1p')"
version="$(printf '%s\n' "$meta" | sed -n '2p')"
echo "Resolved package ${name}@${version} from ${PKG}"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "package-dir=${RESOLVED}"
    echo "package-json=${PKG}"
    echo "name=${name}"
    echo "version=${version}"
  } >> "$GITHUB_OUTPUT"
fi
