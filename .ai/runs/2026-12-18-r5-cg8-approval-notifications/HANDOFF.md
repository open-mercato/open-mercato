# Handoff — 2026-12-18-r5-cg8-approval-notifications

**Last updated:** 2026-12-18T19:07:31Z
**Branch:** feat/r5-cg8-approval-notifications
**PR:** #13165 (draft) https://github.com/open-mercato/open-mercato/pull/13165
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** 63f296326f (Step 1.5)

## What just happened
- Phase 1 done: spec amendments, ledger table + migration + snapshot, privacy/data-exit classification, recipient lookup with org scope and decryption guard, e-mail sending with ledger, switch and locale key, 15 e-mail i18n keys in 5 locales + compat copies.
- Checkpoint 1 green (see checkpoint-1-checks.md).

## Next concrete action
- Step 2.1 — notifications.ts entry customer_groups.approval.requested + lib/approvalNotifications.ts (createForFeature, org restriction, groupKey, guarded companies-v2 link) + 2 i18n keys.

## Blockers / open questions
- none (owner answers D-CG8-1…3 recorded)

## Environment caveats
- Dev runtime runnable: not started
- Browser / UI checks: e-mail render screenshots at the final gate
- Database/migration state: clean (no db:migrate)

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-cg8-approval-notifications-20261218-195002
- Created this run: yes
