- **security: caller data on plain log lines and in the security-scan
  summary runs no workflow command** (.github#365). These printed text
  from the caller's repo or site raw, where a CR, LF, `%`, U+2028 or `##[`
  could start a runner command such as `::stop-commands::` or forge a
  summary field:
  - `smoke-live.mjs`: the page title, asset URLs and `content-type` lines
    now go through `printable()`;
  - `npm-network-retry.sh`: optional package paths from the lock file are
    encoded in its `::warning::`;
  - `summarize-gitleaks.mjs`: a rule ID that is not a plain name is shown
    as `invalid-rule-id`;
  - `summarize-actionlint.mjs`: file names go through `printable()`;
  - security-scan's job summary reads result files by LF only, and shows
    only plain characters in them and in its header lines (`workflow_ref`
    holds the branch name), so no markdown, HTML or `##[` gets through.
