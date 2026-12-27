# CRM request ownership and performance

## Goal and scope

Address the [22 CRM regressions in #13566](https://github.com/open-mercato/open-mercato/issues/13566) together. Preserve scoped reads, decryption, authorization, edit guards and existing contracts. Keep visual design unchanged.

## Implementation plan

1. Bind reads to the active scope and input. Test reverse completion, error recovery and cache eviction.
2. Avoid duplicate requests and repeated rendering. Verify page appends, mutation refresh, filter changes and undo.
3. Overlap independent reads while keeping ordering and permissions intact. Compare outputs and operation counts.
4. Validate the combined branch, then hand off for independent review and UI QA.

## Progress

- [x] Deal edit, currencies and board (01, 03, 05, 18) — 7ea0425a9
- [x] Email, activity history, tasks, tags and addresses (02, 04, 08–11, 16, 19) — ab2688739
- [x] Summary, calendar, widget and map (06, 07, 13, 14, 20) — cf2e13c02
- [x] Lists, inbox, groups, messages and settings (12, 15, 17, 21, 22) — 6ca761609, a04940a44, 3180fd7d6, c74594b4f
- [x] Record validation results and pending checks on [PR #13569](https://github.com/open-mercato/open-mercato/pull/13569)
