- **pages-build-app: keep the e2e report as an artifact** (.github#512). Two
  opt-in inputs, `e2e_report_name` and `e2e_report_paths` (for example
  `playwright-report test-results`), upload those folders for 7 days, also
  when e2e fails. Everyone who can read the repo can open the artifact, so the
  tests must use mocked data only. Callers that set neither input keep the
  same artifacts.
