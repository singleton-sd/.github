#!/usr/bin/env bash
# Compute the next annotated v1.x.y tag for this repository.
# Env:
#   TAGS          newline-separated existing tag names (refs/tags/ prefix ok)
#   LABELS        space/newline/comma-separated PR labels
#   COMMIT_TAGS   newline-separated tags already pointing at this commit
#   LATEST_COMPARE  GitHub compare status of <latest v1.x.y commit>...<target>
#                 (ahead, identical, behind or diverged). Required when a
#                 v1.x.y tag exists: only "ahead" may get a new version, so an
#                 older commit never receives a newer version number.
#   PRINT_LATEST  when 1, print the latest v1.x.y tag (or nothing) and exit.
# Stdout: "create v1.x.y", "skip v1.x.y" or "stale v1.x.y" (target is not
# ahead of that latest tag; nothing to create).
# Exit 0 on create/skip/stale; exit 1 if release:major is present (v2 is out of
# scope) or LATEST_COMPARE is missing while a v1.x.y tag exists. A target that
# is behind or diverged is "stale" first, whatever its labels or tags.
set -euo pipefail

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

is_v1_version() {
  [[ "$1" =~ ^v1\.[0-9]+\.[0-9]+$ ]]
}

collect_tags() {
  local raw="$1" line trimmed
  TAG_LIST=()
  while IFS= read -r line || [ -n "$line" ]; do
    trimmed="$(trim "$line")"
    trimmed="${trimmed#refs/tags/}"
    [ -z "$trimmed" ] && continue
    TAG_LIST+=("$trimmed")
  done <<EOF
$raw
EOF
}

TAG_LIST=()
collect_tags "${TAGS:-}"
EXISTING_TAGS=("${TAG_LIST[@]}")

latest_version_tag() {
  local tag
  local found=()
  for tag in "${EXISTING_TAGS[@]+"${EXISTING_TAGS[@]}"}"; do
    if is_v1_version "$tag"; then
      found+=("$tag")
    fi
  done
  if [ "${#found[@]}" -gt 0 ]; then
    printf '%s\n' "${found[@]}" | sort -V | tail -n1
  fi
}

if [ "${PRINT_LATEST:-}" = 1 ]; then
  latest_version_tag
  exit 0
fi

latest="$(latest_version_tag)"

# An older commit is stale even when it already carries a v1.x.y tag, so a
# dispatch for it fails instead of passing as "skip". identical (the latest
# tagged commit itself) still reaches skip, for a rerun that only moves v1.
case "${LATEST_COMPARE:-}" in
  behind | diverged)
    if [ -n "$latest" ]; then
      echo "Target is not ahead of ${latest} (compare status '${LATEST_COMPARE}'); refusing to give it a newer version." >&2
      printf 'stale %s\n' "$latest"
      exit 0
    fi
    ;;
esac

TAG_LIST=()
collect_tags "${COMMIT_TAGS:-}"
ON_COMMIT=("${TAG_LIST[@]}")

for tag in "${ON_COMMIT[@]+"${ON_COMMIT[@]}"}"; do
  if is_v1_version "$tag"; then
    printf 'skip %s\n' "$tag"
    exit 0
  fi
done

has_major=0
has_minor=0
labels_raw="${LABELS:-}"
labels_raw="${labels_raw//,/ }"
# shellcheck disable=SC2086
set -- $labels_raw
for label in "$@"; do
  case "$label" in
    release:major) has_major=1 ;;
    release:minor) has_minor=1 ;;
  esac
done

if [ "$has_major" -eq 1 ]; then
  echo "::error::release:major is out of scope because a major bump starts a v2 line." >&2
  echo "reject major" >&2
  exit 1
fi

if [ -z "$latest" ]; then
  printf 'create %s\n' "v1.0.0"
  exit 0
fi

if [ -z "${LATEST_COMPARE:-}" ]; then
  echo "::error::LATEST_COMPARE is required when a v1.x.y tag exists (compare status of ${latest}...<target>)." >&2
  exit 1
fi
if [ "${LATEST_COMPARE}" != ahead ]; then
  echo "Target is not ahead of ${latest} (compare status '${LATEST_COMPARE:-unknown}'); refusing to give it a newer version." >&2
  printf 'stale %s\n' "$latest"
  exit 0
fi

ver="${latest#v}"
IFS=. read -r major minor patch <<<"$ver"
if [ "$has_minor" -eq 1 ]; then
  minor=$((10#$minor + 1))
  patch=0
else
  patch=$((10#$patch + 1))
fi
printf 'create v%s.%s.%s\n' "$major" "$minor" "$patch"
