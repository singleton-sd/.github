- **lint-contract's YAML helpers follow GitHub more closely** (.github#411).
  - Booleans resolve the way GitHub reads them (YAML 1.2). Only
    `true`/`false` are booleans, so `on:`, `yes:` and `ON:` are separate
    string keys. Before, they became one `True` and were refused as a
    repeated key. A bare `=` key and a date (`SINCE: 2024-01-01`) are
    strings; a date used to fail as a parse error.
  - Repeated keys are compared as the JSON they are passed on in, so `1:`
    next to `"1":`, or `true:` next to `True:`, is refused rather than one
    silently replacing the other. A second `<<` merge key in one mapping
    counts as a repeat.
  - A document, `jobs:`, job, `runs:` or `steps:` of the wrong kind (a list of jobs,
    a mapping of steps) is an error that also stops lock pruning. Before,
    the `uses:` under it was silently skipped.
  - Both helpers read stdin as UTF-8 under any locale, so non-ASCII text
    can't shift line numbers.
  - `using: Composite` gets the composite-action checks in any case, as the
    runner reads it.
