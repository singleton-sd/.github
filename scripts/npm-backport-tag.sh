#!/usr/bin/env bash
# npm-backport-tag.sh VERSION LATEST (.github#188): print "backport" when
# VERSION is lower than npm's current latest dist-tag LATEST, else nothing.
# assets-publish.yml's npm job then publishes with --tag backport, so a re-run
# for an older release never moves latest back. LATEST may be empty (no
# package or no latest yet). Both must be X.Y.Z; compared numerically.
# Exit codes: 0 decided (stdout "backport" or nothing); 2 with stdout
# "latest-not-semver" only when LATEST is set but not X.Y.Z (a pre-release
# such as 1.0.0-rc.1, or junk), which the npm job turns into a warning and a
# normal publish (.github#230); 1 for anything else, such as a VERSION that
# is not X.Y.Z, which must fail. The marker keeps bash's own exit 2 (a syntax
# error, a bad builtin option) from reading as "not X.Y.Z".
set -euo pipefail
# Values are encoded (% CR LF) so stderr in the step log cannot start a
# workflow command such as ::stop-commands:: (.github#197).
encode() { local s="${1//'%'/%25}"; s="${s//$'\r'/%0D}"; printf '%s' "${s//$'\n'/%0A}"; }
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
version="${1-}"
latest="${2-}"
[[ "${version}" =~ ${semver} ]] || { shown="$(encode "${version}")"; echo "npm-backport-tag: version '${shown}' is not X.Y.Z" >&2; exit 1; }
read -r v1 v2 v3 <<<"${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
[ -n "${latest}" ] || exit 0
[[ "${latest}" =~ ${semver} ]] || { shown="$(encode "${latest}")"; echo "npm-backport-tag: npm latest '${shown}' is not X.Y.Z" >&2; echo latest-not-semver; exit 2; }
read -r l1 l2 l3 <<<"${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
if (( v1 < l1 || (v1 == l1 && (v2 < l2 || (v2 == l2 && v3 < l3))) )); then
  echo backport
fi
