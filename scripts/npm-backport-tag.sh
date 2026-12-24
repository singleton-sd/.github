#!/usr/bin/env bash
# npm-backport-tag.sh VERSION LATEST (.github#188): print "backport" when
# VERSION is lower than npm's current latest dist-tag LATEST, else nothing.
# assets-publish.yml's npm job then publishes with --tag backport, so a re-run
# for an older release never moves latest back. LATEST may be empty (no
# package or no latest yet). Both must be X.Y.Z; compared numerically.
set -euo pipefail
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
version="${1-}"
latest="${2-}"
[[ "${version}" =~ ${semver} ]] || { echo "npm-backport-tag: version '${version}' is not X.Y.Z" >&2; exit 2; }
read -r v1 v2 v3 <<<"${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
[ -n "${latest}" ] || exit 0
[[ "${latest}" =~ ${semver} ]] || { echo "npm-backport-tag: npm latest '${latest}' is not X.Y.Z" >&2; exit 2; }
read -r l1 l2 l3 <<<"${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
if (( v1 < l1 || (v1 == l1 && (v2 < l2 || (v2 == l2 && v3 < l3))) )); then
  echo backport
fi
