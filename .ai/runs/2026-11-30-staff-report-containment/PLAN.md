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
- [x] 1.3 Run TC-TT-029 and record validation — 7ba59cd38e

## Validation

TC-TT-029 passed all three scenarios with feedback enabled. The report recorded 48 feedback-clearance samples and no skips or flaky results. The production app built and started in the disposable environment. Package builds, generation, translation checks, and type checking passed.

The local full unit reruns did not complete cleanly. The failing Runtime Diagnostics Banner, Task Drawer, and form-transition suites all passed when run in isolation. Hosted CI and independent review remain required before merge.
