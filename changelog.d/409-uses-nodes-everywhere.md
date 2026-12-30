- **lint-contract's nested-pin and azure/login checks read only real
  `uses:`** (.github#409). The generated nested-pin block and the
  app-config-read `azure/login` check found pins by scanning every
  `uses:`-shaped line, including text in a `run:` script or a `with:` value.
  So a script line could add a `Lock nested pin` step and a lock entry, or
  stand in for a missing `azure/login` step. Both now read the
  `jobs.<id>.uses`, `jobs.<id>.steps[*].uses` and `runs.steps[*].uses` values
  that YAML places, as the pin collector does since .github#407. If a
  composite a workflow calls doesn't parse, its generated block is left as
  it is and reported as not checked, rather than rewritten from a short list.
  The same goes for a composite with a wrong-kind `steps:` or a `uses:` the
  lint can't read. The block markers count only as comment lines of their
  own outside any `run: |` script or other multi-line value. So a script
  that greps for them, or carries them as comments, no longer moves the
  block. In a file that doesn't parse, more than one of a marker is
  reported as malformed.
