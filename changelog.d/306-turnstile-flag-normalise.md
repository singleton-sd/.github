- **pages-build, pages-build-app-config: the Turnstile guard reads `PUBLIC_LEAD_INTAKE_ENABLED` as the sites do** (.github#306).
  The flag is now trimmed and lowercased before the check, and `true`, `1` or `yes` means on, as in leasemate-marketing's `isLeadIntakeEnabled`.
  The trim strips the same whitespace as JavaScript's `trim()`, Unicode spaces such as a no-break space or a BOM included, whatever the runner's locale.
  Before, `True`, `Yes` or `" true "` turned the site's form on while the guard saw it off. A build with no `PUBLIC_TURNSTILE_SITE_KEY` then deployed a form that could not be sent.
  Such a build now fails with the existing "Set … PUBLIC_TURNSTILE_SITE_KEY" error.
- **pages-build-app-config: a committed `.env*` file can no longer turn the lead form on behind the guard** (.github#306).
  When neither App Configuration nor an input sets `PUBLIC_LEAD_INTAKE_ENABLED` or `PUBLIC_TURNSTILE_SITE_KEY`, the guard step now writes it empty to `GITHUB_ENV`. A set variable wins over `.env.local` and `.env.production.local`, which the build reads.
  A site that kept a non-empty value for either key in a committed `.env*` file the build reads, rather than in App Configuration, now fails with an error that names the file, instead of losing the value. leasemate-marketing commits only `.env.example`, which the build never reads.
  The step runs `scripts/check-turnstile-policy.sh` from the helper checkout instead of its own copy.
  `scripts/check-turnstile-policy.test.sh` runs every case against the script and both workflow steps. It takes the whitespace set from Node's `trim()` and checks every character of it.
