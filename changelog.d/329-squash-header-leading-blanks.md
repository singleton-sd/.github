- **commitlint: one-commit squash header measured as it lands**
  (.github#329). The check took the raw first line of the commit message,
  so a message starting with blank lines (`--cleanup=verbatim`,
  `git commit-tree`, the API) measured 0 characters, and a first paragraph
  spread over several lines measured only its first line. Either could
  pass at PR time and fail the push lint on main. The check now measures
  the longer of git's subject, which a squash uses as the title (the first
  paragraph after any blank lines, each line trimmed and joined with one
  space, as `git log --format=%s` prints it), and the first line as
  written. A message whose first line is
  `gpg: ...` fails (commitlint drops that line, but a squash lands it), and
  so does an empty or blank message.
