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

- [x] 1.1 Change the fixture replacement to select a different character based on the actual matched character, and assert the resulting fixture differs. — 9c0e12b4a4225cc3006dfdbccfcf2d7071d8dae9
- [x] 1.2 Run the existing focused Jest suite repeatedly and check the package typecheck/diff. — 9c0e12b4a4225cc3006dfdbccfcf2d7071d8dae9

Validation: ten independent focused Jest invocations, 6/6 in each, passed. Package build (134/134), generation, rebuild (134/134), package typecheck and diff check passed.
