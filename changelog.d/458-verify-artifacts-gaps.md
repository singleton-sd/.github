- **`scripts/verify-artifacts.mjs` refuses an empty `ARTIFACT_ARCHIVE`**
  (.github#458). Before, a missing job output gave an empty value, and the
  archive passed unchecked. It also refuses a colon in a name and any
  command-line argument, accepts `+` in the archive's file name, and names the
  archive in every error. No workflow calls it yet.
