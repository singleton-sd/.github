- **`scripts/verify-artifacts.mjs` checks a downloaded artifact before a
  token job reads it** (.github#440 step 2, .github#449). It refuses links,
  devices, setuid and setgid bits, `.git*` parts, and names that collide or
  hold control characters. It can also check a tar archive whole and unpack
  it into a new folder. No workflow calls it yet, so nothing changes for
  callers.
