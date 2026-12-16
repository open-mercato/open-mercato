# Notify — 2026-12-16-r5-cg6-approvals-core

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T09:00:43Z — run started
- Brief: step CG6 of the eComm Release 5 re-landing plan — `CustomerPurchaseApproval` with two decision slots and a Money amount, the approval service and factory with single-statement compare-and-set transitions on the database clock, the five `approval.*` events with `recipientUserIds`, and the hourly `expire-approvals` job.
- External skill URLs: none
- Claim run id: f6e1f506-7e4e-4cb6-b44d-1b2985065f80
- Prerequisites verified on origin/main `60340bed37`: CG2b #12565, CG2a #12388, CG1 #10005, shared Money/encryption/privacy helpers, `userHasAllFeatures`, `test:pg-integration`.
- Decision: spec wins over the card (R4); differences D1–D17 logged in PLAN.md.
- Decision: the RL-18 docs PR has not merged; Step 1.1 applies the amendment (orchestrator note).
- Owner decisions applied by recommendation (owner may override): privacy option (a) — keep the rows, erase the decision notes; a release may ship CA7 before CG5a's upgrade action.
- Decision: every Step runs inline (one module, tightly coupled files).
- Size target: ~1,500 code / ~2,300 test lines; split proposal CG6-1/CG6-2 only if the diff passes about twice that.

## 2026-12-16T09:20:00Z — blocker cleared, draft PR opened and claimed
- The first `yarn install` failed with ENOSPC (disk full while the wave-4 worktrees installed in parallel); the claim was released and re-taken once space returned (33 GB free).
- PR #12745 opened as a draft; atomic lock `refs/om-locks/pr-12745` (d4cee125dd), claim comment 7765117579, assignee and `in-progress` verified.
