- **pages-visual's job summary shows caller text as written** (.github#388).
  The visual-review verdict in the job summary was written as raw markdown.
  Its one free caller value, the accept label, could add a link, an image,
  HTML or a heading there. The head SHA comes from the event, and the base
  status and manifest text are filtered. The reason is now one line, and
  every ASCII punctuation character in it is backslash-escaped. A word
  joiner follows `@`, because GitHub still links an escaped e-mail address.
  The runner never read commands from the summary file; this only changes
  how the summary renders.
