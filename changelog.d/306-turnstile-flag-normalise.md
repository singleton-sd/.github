- **pages-build, pages-build-app-config: the Turnstile guard reads `PUBLIC_LEAD_INTAKE_ENABLED` as the sites do** (.github#306).
  The flag is now trimmed and lowercased before the check, and `true`, `1` or `yes` means on, as in leasemate-marketing's `isLeadIntakeEnabled`.
  The trim strips the same whitespace as JavaScript's `trim()`, Unicode spaces such as a no-break space or a BOM included, whatever the runner's locale.
  Before, `True`, `Yes` or `" true "` turned the site's form on while the guard saw it off. A build with no `PUBLIC_TURNSTILE_SITE_KEY` then deployed a form that could not be sent.
  Such a build now fails with the existing "Set … PUBLIC_TURNSTILE_SITE_KEY" error.
  `scripts/check-turnstile-policy.test.sh` now runs every case against both workflows' steps too, and checks that the three copies of the flag block match.
