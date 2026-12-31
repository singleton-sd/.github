#!/usr/bin/env bash
# First step of actions/npm-publish: stop unless the calling repository is
# public. A package from a private repo is never on npmjs (ADR-038 rule 3,
# .github#515). GitHub answers, not an input or the event, so nothing the
# caller passes turns this off and a re-run sees today's visibility.
set -euo pipefail

if [[ ! "${REPOSITORY:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "::error::Could not tell which repository is calling npm-publish. Nothing was published." >&2
  exit 1
fi

if ! command -v gh > /dev/null; then
  echo "::error::npm-publish needs the GitHub CLI (gh) to check that ${REPOSITORY} is public, and this runner has none. Nothing was published." >&2
  exit 1
fi

# --hostname: a GH_HOST from the caller must not choose who answers.
visibility=""
for attempt in 1 2 3; do
  if visibility="$(gh api --hostname github.com "repos/${REPOSITORY}" --jq 'if .private == false then .visibility elif .visibility == "internal" then "internal" elif .private == true then "private" else "" end')"; then
    break
  fi
  visibility=""
  if [ "$attempt" -lt 3 ]; then sleep 5; fi
done

case "$visibility" in
  public)
    echo "Repository ${REPOSITORY} is public."
    ;;
  private|internal)
    why="${REPOSITORY} is ${visibility}. npm-publish publishes only from a public repository, because everyone can read a package on npmjs (ADR-038). Publish it to GitHub Packages instead (docs/lib.md)."
    if [ "${DRY_RUN:-}" = true ]; then
      echo "::warning::Dry run: a real run would stop here. ${why}"
    else
      echo "::error::${why}" >&2
      exit 1
    fi
    ;;
  *)
    echo "::error::Could not read the visibility of ${REPOSITORY} from GitHub, so nothing was published. Re-run the job; if it fails again, check that GitHub's API is up." >&2
    exit 1
    ;;
esac
