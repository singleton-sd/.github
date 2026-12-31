#!/usr/bin/env bash
# Optional .template-version check for app-verify.yml (.github#60; Pato,
# decision card on singleton-sd/react-app-template#11, 18 Dec 2026, 4:44 PM
# AEDT: "Shared app-verify input").
#
# A repo made from a template records the template commit it came from in
# .template-version (ADR-025, ADR-026 research section 6), so drift is
# `git diff <sha>..main` in the template. Only for templates that record a
# commit SHA (react-app-template): db-template copies record a release tag
# (X.Y.Z, docs/db.md) and must not set this input. The template itself ships an UNSET
# marker. With TEMPLATE_REPO set (the template_version_check input, e.g.
# singleton-sd/react-app-template), the file in WORKING_DIRECTORY must:
#   - hold a 40-character lowercase hex SHA (whitespace around it is fine), or
#   - hold the UNSET marker (a first word of UNSET), and only when
#     GITHUB_REPOSITORY is TEMPLATE_REPO (the template itself).
# Anything else fails, naming the README step. Empty TEMPLATE_REPO: nothing
# is checked. Plain bash, no caller code; runs before the install.
#
# Env: TEMPLATE_REPO, WORKING_DIRECTORY (default .), GITHUB_REPOSITORY.
set -euo pipefail

template="${TEMPLATE_REPO:-}"
if [ -z "$template" ]; then
  echo "template_version_check not set: .template-version is not checked."
  exit 0
fi
if ! [[ "$template" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ ]]; then
  # Encode %, CR and LF for the workflow command (.github#197).
  shown="${template//'%'/%25}"; shown="${shown//$'\r'/%0D}"; shown="${shown//$'\n'/%0A}"
  echo "::error::template_version_check must be an owner/repo name such as singleton-sd/react-app-template, got '${shown}'."
  exit 1
fi
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
wd="${WORKING_DIRECTORY:-.}"
file="${wd%/}/.template-version"
fix="set .template-version to the ${template} commit SHA this repo was created from (the template README's \"Use this template\" step)"

if [ -L "$file" ] || [ ! -f "$file" ]; then
  echo "::error file=${file}::${file} is missing (or not a regular file): ${fix}."
  exit 1
fi
# The file holds one short line; refuse anything large rather than read part.
size="$(wc -c < "$file")"
if [ "$size" -gt 4096 ]; then
  echo "::error file=${file}::${file} is ${size} bytes; it must hold only the commit SHA: ${fix}."
  exit 1
fi
content="$(tr -d '\r' < "$file")"
trimmed="$(printf '%s' "$content" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' | sed -e '/^$/d')"
if [ -z "$trimmed" ]; then
  echo "::error file=${file}::${file} is empty: ${fix}."
  exit 1
fi
if [[ "$trimmed" =~ ^[0-9a-f]{40}$ ]]; then
  echo "OK .template-version: ${trimmed} (template ${template})"
  exit 0
fi
# No pipe to head: it can close the pipe first, and pipefail then ends the
# script without a message (.github#491).
first="${trimmed%%$'\n'*}"
if [[ "$first" =~ ^UNSET($|[^A-Za-z0-9_]) ]]; then
  # GitHub repository names are case-insensitive.
  if [ "${repo,,}" = "${template,,}" ]; then
    echo "OK .template-version: UNSET marker in the template itself (${repo})"
    exit 0
  fi
  echo "::error file=${file}::${file} still holds the template's UNSET marker: ${fix}."
  exit 1
fi
echo "::error file=${file}::${file} does not hold a 40-character lowercase commit SHA: ${fix}."
exit 1
