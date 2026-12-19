// Shared commit rules for Singleton SD repos (.github#101). The type picks
// the release bump in release-version.yml: fix/perf = patch, feat = minor,
// "!" or a BREAKING CHANGE footer = major (milestone or manual run only),
// every other type = no release.
//
// Callers copy this file as commitlint.config.mjs for their husky
// commit-msg hook (docs/release.md); commitlint.yml always lints with this
// copy, so a local edit cannot loosen CI.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test'],
    ],
    // Types are the contract; subject case is not.
    'subject-case': [0],
    // Dependabot bodies and footers carry long links and release notes.
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
    // Body lines such as "docker: true ..." parse as footer tokens; trailers
    // are free-form here.
    'footer-leading-blank': [0],
  },
};
