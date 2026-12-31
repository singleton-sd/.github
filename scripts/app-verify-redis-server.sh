#!/usr/bin/env bash
# app-verify.yml redis_server (.github#457): put a redis-server binary on
# PATH for tests that start their own server. The runners have no sudo or
# apt, so copy it out of the Debian image, for the runner's architecture.
# Runs before the install, so before any caller code.
set -euo pipefail

# An index digest (amd64 and arm64). Nothing updates it by itself: bump it by
# hand, like the Redis service image in app-verify.yml.
REDIS_IMAGE="redis:8.2-bookworm@sha256:1aae156b97bda62ea7adf0ad0fa1e01985040b190209f669b82408caa110a3b6"

dest="${RUNNER_TEMP:?}/redis-server-bin"
mkdir -p "$dest"
docker pull --quiet "$REDIS_IMAGE"
cid="$(docker create "$REDIS_IMAGE")"
# -v: the image declares a volume, which would stay on the runner.
trap 'docker rm -fv "$cid" >/dev/null 2>&1 || true' EXIT
docker cp "${cid}:/usr/local/bin/redis-server" "${dest}/redis-server"
chmod 755 "${dest}/redis-server"
# Fails here, not in a test, when the runner lacks a library it needs.
"${dest}/redis-server" --version
echo "$dest" >> "${GITHUB_PATH:?}"
