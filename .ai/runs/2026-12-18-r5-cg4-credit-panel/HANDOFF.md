# Handoff — 2026-12-18-r5-cg4-credit-panel

**Last updated:** 2026-12-18T16:58:42Z
**Branch:** feat/r5-cg4-credit-panel
**PR:** https://github.com/open-mercato/open-mercato/pull/13134 (draft)
**Current phase/step:** Phase 2 Step 2.2 (spec changelog entry), then the final gate
**Last commit:** 4633beda26 — test(customer_groups): add TC-CGRP-037 credit panel UI spec

## What just happened
- Owner decision RL-48 (option b) applied in 1.3-coupling-fix: `customers` in `optionalRequires` with the capability label; the company link renders only when `useModuleEnabled('customers')` is true. `check:module-coupling --fail` passes with 0 new pairs.
- Step 1.4: create, edit and adjust dialogs (CrudForm `decimal` fields, MoneyInput bodies, idempotency key, error-code mapping, gating); 21 new jsdom tests.
- Step 2.1: TC-CGRP-037 (4 tests) passes on an ephemeral environment; TC-CGRP-018/033/035/036 re-run green. Screenshots in checkpoint-2-artifacts/.
- Follow-up docs issue #13144 opened (RL-44).

## Next concrete action
- Step 2.2: spec §18 entry (draft text ready in the previous session's scratch; wording in the CG4 part file "Docs prerequisites" plus the RL-48 bullet).
- Merge origin/main, run the final gate, om-auto-review-pr, labels, ready flip.

## Blockers / open questions
- None.

## Environment caveats
- Dev runtime runnable: yes (ephemeral, `yarn test:integration:ephemeral`)
- Browser / UI checks: TC-CGRP-037 screenshots
- Database/migration state: clean (no migration in this card)

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-cg4-credit-panel-20261218-150523
- Created this run: no (reused from the create run; HEAD matched the pushed head)
