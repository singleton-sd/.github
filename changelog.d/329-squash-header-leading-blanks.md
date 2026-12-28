- **commitlint: one-commit squash header measured as commitlint parses
  it** (.github#329). The check took the raw first line of the commit
  message, so a message starting with blank lines (`--cleanup=verbatim`,
  `git commit-tree`, the API) measured 0 characters, and its real header
  could pass at PR time and fail the push lint on main. The header is now
  the first line after any blank lines. A message whose first line is
  `gpg: ...` fails: commitlint drops that line, but a squash lands it.
