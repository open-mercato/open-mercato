# Stabilize the approval email recipient test fixture

## Goal

Eliminate a random no-op in the existing approval email recipient test, which caused an unrelated main PR CI run to fail.

## Scope

- `packages/customer-groups/src/modules/customer_groups/lib/__tests__/approvalEmailRecipients.test.ts`.
- Preserve the existing recipient filtering and telemetry assertions, and ensure the generated synthetic fixture differs from its original value.

## Implementation Plan

### Phase 1: Deterministic fixture

1.1 Change the fixture replacement to select a different character based on the actual matched character, and assert the resulting fixture differs.
1.2 Run the existing focused Jest suite repeatedly and check the package typecheck/diff.

## Risks

The change affects test data only. Keep the existing behavior assertions and use the repository test runner.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Deterministic fixture

- [ ] 1.1 Change the fixture replacement to select a different character based on the actual matched character, and assert the resulting fixture differs.
- [ ] 1.2 Run the existing focused Jest suite repeatedly and check the package typecheck/diff.
