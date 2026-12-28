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
  - a separator whose colons, or a legacy `##[` whose characters, have an
    ignorable code point between them (controls, format characters,
    combining marks), which the runner's culture-aware IndexOf skips, and a
    `##[` or `::` it passes over because a combining mark or another
    grapheme extender follows (the runner then reads the legacy form);
  - `internal-set-repo-path`, which is registered only for runner plugins,
    so in a step the runner reads the legacy form on that line.
  Checked against the runner's ActionCommand.cs. Where matching it exactly
  would take more, the helper errs towards more commands. It starts a stop
  only on a literal `stop-commands`, on a line of printable ASCII and tab
  (where the runner's culture-aware matching is ordinal), with a token no
  fold makes a command name, and only while its stopped state surely
  matches the runner's: after a resume that is not certain, or any stop
  line it did not take, no stop starts again. The legacy parse is now
  linear.
