// Shared commit rules for Singleton SD repos (.github#101). The type picks
// the release bump in release-version.yml: fix/perf = patch, feat = minor,
// "!" or a BREAKING CHANGE footer = major (milestone or manual run only),
// every other type = no release.
//
// Callers copy this file as commitlint.config.mjs for their husky
// commit-msg hook (docs/release.md); commitlint.yml always lints with this
// copy, so a local edit cannot loosen CI.

// release-version.yml's analyzer (semantic-release, conventionalcommits
// preset) reads a commit as a revert only in git's own form: the header
// Revert "<header>" and the line "This reverts commit <full sha>.". It then
// drops the reverted commit when both the header and the SHA match it
// exactly, so a revert of an unreleased commit releases nothing, and a
// revert of a released one releases a patch (.github#259). REVERT accepts
// only that form: a full 40-character SHA, and a header that ends at the
// closing quote, so a squash-landed 'Revert "..." (#N)' fails the push lint
// instead of passing without cancelling anything.
// The SHA line must be the first body paragraph, as git writes it: the
// analyzer's pattern reads everything before "This reverts commit" as the
// header, so text in between would stop the match.
export const REVERT = /^Revert "[^\r\n]+"\r?\n\r?\nThis reverts commit [0-9a-f]{40}\./;
// git's message for a revert of a merge commit (GitHub's Revert button on a
// PR landed with a merge commit). The analyzer cancels nothing for it. It
// passes with a warning (Pato, 27 Dec 2026, recorded on .github#259).
export const MERGE_REVERT =
  /^Revert "[^\r\n]+"\r?\n\r?\n(?:[\s\S]*\n)?This reverts commit [0-9a-f]{40},\s+reversing\s+changes\s+made\s+to\s+[0-9a-f]{40}\./;
// A typed "revert: ..." commit with git's SHA line. The analyzer cancels the
// commit only if the header after "revert: " is the original header, which
// lint cannot check, so it warns. Its pattern takes only a bare "revert:":
// "revert(scope): ..." or "revert!: ..." with a SHA line is never read as a
// revert, so revert-released fails it. That pattern ignores case and allows
// any space before the SHA line, so this does too: a lowercase or indented
// "this reverts commit" still cancels. Squashed, its header gains " (#N)"
// and cancels nothing, so commitlint.yml fails it at PR time while
// squash_merge is true (.github#351). With /i, "Revert:" or "REVERT:" also
// match, but the type rules fail those anyway.
export const TYPED_REVERT = /^revert: [\s\S]*\n\s*this reverts commit /i;
const SCOPED_REVERT = /^revert(\([^)]*\)!?|!): [\s\S]*\nThis reverts commit /;
const BACKOUT = 'docs/release.md#backing-out-a-breaking-change';

// commitlint's default ignores, less its "Revert ..." one, which passed every
// revert unchecked, even one that cancels nothing. Merge commits, fixup!
// and release commits stay ignored. The list is copied (from
// @commitlint/is-ignored 21.3.0) because callers copy this file and cannot
// import a transitive package.
const IGNORES = [
  /^((Merge pull request)|(Merge (.*?) into (.*?)|(Merge branch (.*?)))(?:\r?\n|$))/,
  /^(Merge tag (.*?))(?:\r?\n|$)/,
  /^(R|r)eapply (.*)/,
  /^(amend|fixup|squash)!/,
  // A version alone, or chore(...): and a version, with an optional
  // [skip ci] / [ci skip] / (skip ci) tag, as the default allows.
  /^(chore(\([^)]+\))?: ?)?v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?(\s+[[(](skip|ci)[-\s](ci|skip)[\])])?\s*(\r?\n|$)/i,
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
          SCOPED_REVERT.test(raw)
            ? [
                false,
                `release-version.yml reads only a bare "revert: <header>" (or git's Revert "<header>") as a revert, so "revert(scope):" or "revert!:" with a "This reverts commit" line cancels nothing and releases nothing (${BACKOUT})`,
              ]
            : !/^(R|r)evert /.test(raw) || REVERT.test(raw) || MERGE_REVERT.test(raw)
            ? [true]
            : [
                false,
                `a "Revert ..." commit must keep git's message exactly: the header Revert "<header>" with nothing after the closing quote (a squash merge adds " (#N)"), then the line "This reverts commit <full 40-character sha>." as the first body paragraph. Otherwise release-version.yml does not cancel the reverted commit (${BACKOUT})`,
              ],
        // A revert of a merge commit passes, but cancels nothing.
        'revert-merge': ({ raw = '' }) =>
          MERGE_REVERT.test(raw)
            ? [
                false,
                `this reverts a merge commit, so release-version.yml cancels none of the commits it brought in: they still count for the next release. To back them out, git revert each of them (${BACKOUT})`,
              ]
            : [true],
        'revert-typed': ({ raw = '' }) =>
          TYPED_REVERT.test(raw)
            ? [
                false,
                `release-version.yml cancels the reverted commit only if this header, after "revert: ", is its header exactly and the next body paragraph is "This reverts commit <its full sha>.", which lint cannot check. git revert's own message, Revert "<header>", is safer (${BACKOUT})`,
              ]
            : [true],
        // type-empty and subject-empty, except for a merge revert, whose
        // header is git's Revert "..." form (it has no type).
        'type-required': ({ type, raw = '' }) =>
          type || MERGE_REVERT.test(raw) ? [true] : [false, 'type may not be empty'],
        'subject-required': ({ subject, raw = '' }) =>
          subject || MERGE_REVERT.test(raw) ? [true] : [false, 'subject may not be empty'],
        // header-max-length, except for a merge revert: git writes its
        // header from the merge commit's, which a long branch name can push
        // past 100. The parser gives a null header when it drops the first
        // line (a gpg: line, .github#348).
        'header-length': ({ header, raw = '' }) =>
          (header ?? '').length <= 100 || MERGE_REVERT.test(raw)
            ? [true]
            : [false, `header must not be longer than 100 characters, current length is ${(header ?? '').length}`],
      },
    },
  ],
  rules: {
    'revert-released': [2, 'always'],
    'revert-merge': [1, 'always'],
    'revert-typed': [1, 'always'],
    'type-empty': [0],
    'subject-empty': [0],
    'type-required': [2, 'always'],
    'subject-required': [2, 'always'],
    'header-max-length': [0],
    'header-length': [2, 'always'],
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
