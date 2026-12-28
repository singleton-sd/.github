- **commitlint: a null header fails with a rule message, not a crash**
  (.github#348). A message whose first line is `gpg: …` parses with a
  null header, and the shared `header-length` rule threw a TypeError on
  it. It now treats the header as empty, so such a message fails with
  `type-required` and `subject-required`. A message made only of `gpg:`
  lines still passes: commitlint reports it valid before any rule runs.
