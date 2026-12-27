// Shared commit rules for Singleton SD repos (.github#101). The type picks
// the release bump in release-version.yml: fix/perf = patch, feat = minor,
// "!" or a BREAKING CHANGE footer = major (milestone or manual run only),
// every other type = no release.
//
// Callers copy this file as commitlint.config.mjs for their husky
// commit-msg hook (docs/release.md); commitlint.yml always lints with this
// copy, so a local edit cannot loosen CI.

// A revert releases a patch only when release-version.yml's analyzer
// (conventional-changelog-conventionalcommits) reads it as a revert: GitHub's
// form, Revert "<header>" with the line "This reverts commit <sha>." (.github#259).
// Its pattern, with the SHA required to be hex.
export const REVERT = /^(?:Revert|revert:)\s"?([\s\S]+?)"?\s*This reverts commit ([0-9a-f]{7,40})\./i;

// commitlint's default ignores, less its "Revert ..." one, which passed every
// revert unchecked, even one that releases nothing. Merge commits, fixup!
// and release commits stay ignored. The list is copied (from
// @commitlint/is-ignored 21.3.0) because callers copy this file and cannot
// import a transitive package.
const IGNORES = [
  /^((Merge pull request)|(Merge (.*?) into (.*?)|(Merge branch (.*?)))(?:\r?\n|$))/,
  /^(Merge tag (.*?))(?:\r?\n|$)/,
  /^(R|r)eapply (.*)/,
  /^(amend|fixup|squash)!/,
  // A version alone, or chore(...): and a version, with an optional skip tag.
  /^(chore(\([^)]+\))?: ?)?v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?(\s+[[(][a-z]+[-\s][a-z]+[\])])?\s*(\r?\n|$)/i,
  /^(Merged (.*?)(in|into) (.*)|Merged PR (.*): (.*))/,
  /^Merge remote-tracking branch(\s*)(.*)/,
  /^Automatic merge(.*)/,
  /^Auto-merged (.*?) into (.*)/,
];

export default {
  extends: ['@commitlint/config-conventional'],
  defaultIgnores: false,
  ignores: [(message) => REVERT.test(message) || IGNORES.some((re) => re.test(message))],
  plugins: [
    {
      rules: {
        // Says why a Revert ... commit failed; the other rules only say its
        // type is empty.
        'revert-released': ({ raw = '' }) =>
          !/^(R|r)evert /.test(raw) || REVERT.test(raw)
            ? [true]
            : [
                false,
                'a "Revert ..." commit must keep GitHub\'s form, Revert "<header>" and the line "This reverts commit <sha>.", or release-version.yml releases nothing. A revert of a merge commit ("..., reversing changes made to ...") is never released: revert the commits it brought in, or write a typed commit such as "fix: revert ..."',
              ],
      },
    },
  ],
  rules: {
    'revert-released': [2, 'always'],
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
