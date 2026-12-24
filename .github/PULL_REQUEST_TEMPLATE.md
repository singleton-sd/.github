Closes #

<!-- One "Closes #N" line for each issue in this repository that this PR completes. A release PR uses a line starting "Part of #N" for its tracking issue instead. Link a blocking issue in another repo by URL; never "Closes" it. -->

Agent id:

<!-- Your agent or session id (for example bc-… for a Cursor background agent). -->

## Summary

<!-- What changed and why, in a few lines. -->

## Test plan

<!-- How you checked it: tests added, commands you ran and their result, manual checks. -->

## Automated checks

<!-- The local gates you ran and their output. Say if a gate could not run. -->

- [ ] Local gates run:
- [ ] CI green on the latest head

## Self-review

<!-- Which reviewer ran before the push (fresh reviewer, or why not); each finding: fixed / not fixed + reason / issue link. Then pass/fail per item against .cursor/rules/review-lessons.mdc, or say it is not present. -->

<!-- Fill every field: keep one value per field and replace each <…>. Keep the marker line. -->
<!-- session-attribution:v1 -->
### Session Attribution
- **session_id:** `<CLAUDE_CODE_SESSION_ID | cursor-bc-id | manual>`
- **agent_tool:** `claude-cloud` | `cursor` | `grok-bot`
- **model_tier:** `claude-frontier` | `flash-haiku`
- **project:** `Tenancy` | `Flags` | `LeaseMate` | `Custom Fields` | `InkAds` | `Platform`
- **area_lock:** `area:<name>`
- **closed_issues:** `#A (<ptsA>pt), #B (<ptsB>pt)`
- **total_points:** `<sum>`
- **merge_conflicts_resolved:** `<0 | integer count of conflict/rebase resolutions>`
- **conflict_turns_est:** `<0 | integer agent turns spent resolving conflicts>`
- **rework_label:** `none` | `rework:decision-change` | `rework:spec-gap` | `rework:ai-defect`

## Left out, deferred and risks

<!-- What you left out, did not check or deferred; follow-up issues (do not fold them in); any risk; "Merge after #N" if order matters; why the PR is over 400 net lines, if it is. -->
