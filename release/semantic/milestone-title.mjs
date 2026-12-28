// Milestone title rules, with no dependencies so scripts/release-docs.test.mjs
// can check them against the documented callers' group (.github#328).
import { escapeData, printable } from '../../scripts/workflow-command.mjs';

/**
 * Only a milestone whose title starts with v<digit> asks for a release.
 * Others ("Visual polish") are planning milestones: closing one is a no-op.
 * A v<digit> title that is malformed or not the next version still fails.
 */
export const isReleaseMilestone = (title) => /^v\d/.test(String(title ?? '').trim());

// The documented callers' concurrency group (docs/assets.md, docs/release.md)
// keeps a closed milestone in the release queue when its raw title starts
// with a space or v<digit>; GitHub's startsWith ignores case. Where that
// disagrees with isReleaseMilestone, the run warns (.github#307, .github#328).
const callerQueues = (title) => /^( |v\d)/i.test(String(title ?? ''));

/** A warning when the caller's group and this run disagree about the title, or ''. */
export function milestoneQueueWarning(title) {
  if (!title) return '';
  // Shown exactly: % is encoded too, so the runner doesn't decode it.
  const shown = escapeData(printable(String(title)));
  if (callerQueues(title) && !isReleaseMilestone(title)) {
    return `::warning::Milestone "${shown}" joined the release queue but is not a release milestone (v<digit>, lowercase, after trimming): this run releases nothing, and it may have replaced a waiting push run, whose release then waits for the next push. Rename the milestone so it doesn't start with V<digit> or a space (.github#328).\n`;
  }
  if (!callerQueues(title) && isReleaseMilestone(title)) {
    return `::warning::Milestone "${shown}" releases, but its title starts with whitespace other than a space, so the caller's group ran it outside the release queue, possibly at the same time as another release run. Rename the milestone so it starts with v<version> (.github#307).\n`;
  }
  return '';
}
