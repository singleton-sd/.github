- **`lint-contract --write-lock` matches `gh actions-lock` after a bump**
  (.github#400). It drops `actions.lock` dependency entries that no pin
  reaches (directly, or through a kept entry's `uses:` list of nested
  actions), and gives a new SHA the `owner_id`/`repo_id` of its repository's
  other entries, so a bump needs no hand edit. Verify mode now fails on an
  unused dependency entry. When a bumped composite's older entry listed
  nested actions, which only `gh actions-lock` can resolve online, the older
  entry stays and every run warns (even a failing one) until they are
  refreshed; a partial bump, with the older version still pinned elsewhere,
  warns too. `--write-lock` refuses to overwrite a lock that isn't valid
  YAML.
