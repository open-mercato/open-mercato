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

## 2026-12-16T11:40:00Z — implementation complete, checkpoint folded into the final gate
- Steps 1.2–2.4 committed (1d436c106e … 5514663e95). Steps 1.4 and 1.5 share the service file: 1.4 carries the whole service, and 1.5 adds the decide/withdraw suite (see "Execution notes" in PLAN).
- Checkpoint 1 was not run separately. The final gate subsumed it, and the targeted checks (unit suites, package typecheck, real-PG suite) ran before each commit.
- UI pass skipped: there is no UI in this step.
- The scratchpad directory was wiped twice during the run; logs moved to the git-ignored `.ai/tmp/cg6-logs` in the worktree.

## 2026-12-16T13:00:00Z — final gate and review
- Gate fix 2.5 (caf718f1c6): module coupling flagged `R1:customer_groups:scheduler`; it is now declared in `optionalRequires: ['scheduler']`, with labels in 5 locales.
- `om-auto-review-pr --autofix` was delegated to an independent reviewer subagent. It found 1 High, 1 Medium and 4 Low findings:
  - fixed in 2.6 (64bc16c725): the RLS table inventory row
  - fixed in 2.7 (c26b2854cd): the requester company check, the future `expiresAt` check, and a bounded retry
  - declined with reasons in the review comment: privacy export (owner option (a), same as credit) and the expired-event retry (same pattern as credit; derived expiry keeps reads right)
- Gate fix 2.8 (a8b1ad4b57): core `moved-ecommerce-modules-compat` needs byte-identical compat copies of the locales and the migration snapshot.
- `build:app` runs out of heap at the default 8 GB `OM_BUILD_NODE_OPTIONS` and passes with CI's 12 GB.
- Remaining `yarn test` failures are pre-existing or caused by load; see final-gate-checks.md.
- Review posted as a comment: GitHub blocks self-approval, so the PR needs an independent approval.
