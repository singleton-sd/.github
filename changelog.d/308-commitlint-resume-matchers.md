- **commitlint: commands always resume, and no problem matcher reads
  commit text** (.github#308). Both lint steps now print the resume line
  after a newline. Before, commitlint output that ended without a LF left
  `partial::<token>::`, which doesn't resume commands, so the step's
  `::error::` annotation was dropped. A new step removes setup-node's `tsc`
  and `eslint` problem matchers before linting, since `::stop-commands::`
  leaves matchers on. Until now a commit body line such as
  `src/a.ts(1,1): error TS1: x` could make an annotation.
