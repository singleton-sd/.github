- **`--write-lock` refuses a lock with a broken `dependencies` section**
  (.github#405). A lock that parsed but had `dependencies` null or missing,
  next to stray top-level keys (entries dedented in a merge, or a misspelled
  `dependecies:`), was rewritten from the pins alone. That dropped every
  `owner_id`/`repo_id` and the nested-only entries. Any top-level key outside
  `version`, `workflows` and `dependencies`, a missing `dependencies` key,
  or any repeated key (a second `dependencies:`, an entry twice) now counts
  as unreadable. The lock this lint writes for no pins
  (`dependencies:` empty) still regenerates. The error says "not a readable
  lock" rather than "not valid YAML".
