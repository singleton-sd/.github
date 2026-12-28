- **`runnerCommands()` counts commands the way the runner does** (.github#389).
  This is the test helper every escaping test uses. It under-counted some
  commands the runner runs, so a test could pass with a live command in
  the output:
  - a property or message holding U+2028 or U+2029;
  - a line led by U+0085;
  - a resume line the runner accepts: a token holding one of those, a tab
    or a colon; a token on a `stop-commands` line with properties; an
    escaped token; a different case; or the legacy form after a `::` name
    the runner doesn't know. Missing it meant every command after was
    missed too.
  - an empty token, a command name or `pause-logging`, which the runner
    refuses, so it stops nothing.
  Where the runner's rule is uncertain, it now errs towards more commands:
  it also reads each line with format characters and NUL removed, matches
  names under both case folds, and starts a stop only on a literal
  `stop-commands` with a token no fold makes a command name.
