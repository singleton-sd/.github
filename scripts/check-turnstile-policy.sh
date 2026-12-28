#!/usr/bin/env bash
# Keep in sync with the "Require Turnstile site key" step in
# .github/workflows/pages-build.yml
set -euo pipefail
# BEGIN lead-intake-flag
# Read the flag as the sites do (.github#306): trim it as JavaScript's
# String.prototype.trim() does, whatever the runner's locale, lowercase it,
# and take true, 1 or yes as on (leasemate-marketing
# src/lib/lead-intake-flag.ts).
enabled="$(python3 -I -c '
import os
ws = "\t\n\v\f\r \u00a0\u1680" + "".join(map(chr, range(0x2000, 0x200B))) + "\u2028\u2029\u202f\u205f\u3000\ufeff"
flag = os.environb.get(b"PUBLIC_LEAD_INTAKE_ENABLED", b"").decode("utf-8", "surrogateescape").strip(ws).lower()
print(1 if flag in ("true", "1", "yes") else 0)
')"
# END lead-intake-flag
case "${TURNSTILE_POLICY}" in
  always)
    if [ -z "${PUBLIC_TURNSTILE_SITE_KEY:-}" ]; then
      echo "::error::Set repository variable PUBLIC_TURNSTILE_SITE_KEY (public site key only)."
      exit 1
    fi
    ;;
  when-lead-intake-enabled)
    if [ "$enabled" = 1 ] && [ -z "${PUBLIC_TURNSTILE_SITE_KEY:-}" ]; then
      echo "::error::Set repository variable PUBLIC_TURNSTILE_SITE_KEY (public site key only) before enabling PUBLIC_LEAD_INTAKE_ENABLED."
      exit 1
    fi
    ;;
  *)
    # Encode %, CR and LF for the workflow command (.github#197).
    shown="${TURNSTILE_POLICY//'%'/%25}"; shown="${shown//$'\r'/%0D}"; shown="${shown//$'\n'/%0A}"
    echo "::error::Unknown turnstile_policy '${shown}' (expected always or when-lead-intake-enabled)."
    exit 1
    ;;
esac
