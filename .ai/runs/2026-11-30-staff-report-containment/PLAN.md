# Resume the staff report containment regression

Issue #8597 is covered by PR #8605. The PR was held until the report layout fix in #8595 reached main. That dependency is now present.

## Scope

Preserve TC-TT-029 and its owned fixtures. Reconcile the existing PR with main, verify the browser checks on the resulting head, and record the validation and review outcome.

## Non-goals

Keep the staff report implementation, API and database schema outside this follow-up.

## Assumptions

Use the repository-managed disposable environment. The feedback-CTA assertion requires demo feedback to be enabled.

## Progress

### Phase 1. Reconcile and verify

- [x] 1.1 Add the browser regression and owned fixtures — 2c19fa7750
- [x] 1.2 Reconcile with main after #8595 — base 3914e058b1
- [ ] 1.3 Run TC-TT-029 and validate the updated PR
