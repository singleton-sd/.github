- **pages-visual's job summary shows caller text as written** (.github#388).
  The visual-review verdict in the job summary holds caller values: the head
  SHA, the accept label and the base status. Before, they were written as
  raw markdown, so a value could add a link, an image, HTML or a heading
  there. The reason is now one line, and every ASCII punctuation character
  in it is backslash-escaped. A word joiner follows `@`, because GitHub still
  links an escaped e-mail address. The runner never read commands from the
  summary file; this only changes how the summary renders.
