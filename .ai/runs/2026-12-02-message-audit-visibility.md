# Enforce message visibility in audit history

Preserve the Messages read policy when action history is displayed or exported. Cover historical draft and recipient changes, existing audit rows, and disabled modules. Preserve stored snapshots and replay data.

## Implementation plan

1. Dispatch audit redaction by resource prefix and retain the CRM provider registration.
2. Apply Messages read authorization to current and historical message data in audit responses.
3. Verify JSON, related history, CSV, and retention of authorized access.

## Risks

Historical versions can have different recipients or visibility. Any row whose authorization cannot be established must keep audit metadata and suppress its content. Validation runs locally in the isolated worktree.

## Validation

Main passed generation, package and application builds, i18n checks, type checking, and the isolated authorization regression. The first full unit run passed the core tests and identified two context-budget failures in create-app. Both passed on rerun after the redundant compatibility note was removed.

The 0.10 backport passed 165 focused tests. The release base has pre-existing conflict markers that block its package build.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Enforce message audit visibility

- [x] 1.1 Route redaction by resource prefix — f7e6fcdd68
- [x] 1.2 Enforce scoped message history authorization — bc16d7e67b
- [x] 1.3 Verify audit readers and authorization regressions — 07df677839
