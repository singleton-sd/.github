- **lint-contract collects pins only where GitHub reads them, and fails on
  any other shape** (.github#407). Pins were read from every line that
  looked like `uses:`, so:
  - a valid `uses` in another shape (`"uses":`, `uses :`, a flow mapping,
    an anchor or tag, the value on the next line) escaped the SHA-pin rule,
    and since .github#400 its lock entry was called unused and pruned;
  - a `uses:` line inside a `run:` script was read as a pin.
  Now YAML gives the line of each `jobs.<id>.uses`, `jobs.<id>.steps[*].uses`
  and `runs.steps[*].uses` value, and that line must be a block
  `uses: <value> # vX.Y.Z` line (quoted key or value allowed), or the lint
  fails. Other `uses:` text is not collected as a pin, and a step reused
  through an alias counts once. A repeated key in any workflow or action
  (two `uses:`, two `steps:`, two `jobs:`) is a parse error, as in
  actionlint, instead of hiding the first copy. (The nested-pin and app-config checks still
  read `uses:` lines; .github#409.) A failing file, or one that doesn't parse, turns off lock
  pruning. The self-test caller check reads the parsed `jobs.<id>.uses`.
