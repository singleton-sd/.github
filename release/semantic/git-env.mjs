// Shared by run.mjs (release-version.yml) and classify.mjs (lib-publish plan).
// No semantic-release import here: classify runs on the caller's Node.

/**
 * No repository-local git hooks or fsmonitor while the App token is around:
 * GIT_CONFIG_* entries outrank the checkout's own .git/config, and HUSKY=0
 * keeps a caller's husky commit-msg hook out of @semantic-release/git's commit.
 */
export function hardenGitEnv(env) {
  const out = { ...env, HUSKY: '0' };
  const extra = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
  ];
  let count = Number.parseInt(out.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  for (const [key, value] of extra) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}
