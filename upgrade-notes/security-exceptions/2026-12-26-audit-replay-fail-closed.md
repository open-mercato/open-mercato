---
surface: "CommandBus.undo() / CommandBus.execute(..., { redoLogEntry }) replay of commands without a declared policy (§2/§3) and isAuditReplayOrganizationAllowed / authorizeAuditReplayWithEntityManager (packages/core/src/modules/audit_logs/lib/replayAuthorization.ts) handling of organization_id = null / tenant-wide rows (§2/§3)"
classification: STABLE
spec: .ai/specs/2026-12-26-audit-replay-authorization.md
waiver_by: "@kmrosiek"
pr: 14782
---

## Audit replay fail-closed authorization & tenant-wide scope tightening (2026-12-26)

This record covers two contract behaviors of audit-log undo/redo:

1. **`CommandBus` replay without a declared policy:** `CommandBus.undo()` and `CommandBus.execute(..., { redoLogEntry })` accepted undoable commands that declare no replay permission, relying on the `audit_logs.{undo,redo}_{self,tenant}` features alone (`#10694`, `#13937`). Such commands are now rejected with `403`.
2. **Tenant-wide audit rows:** `isAuditReplayOrganizationAllowed` and `authorizeAuditReplayWithEntityManager` did not require tenant-wide access for tenant-wide and `organization_id = null` rows. They now require unrestricted tenant-wide access.

**Qualifying argument:** The permissive behavior is itself the security defect. An allow-when-undeclared fallback, a deprecation bridge, a feature flag, or a config toggle would keep it available for the entire deprecation window.

**Minimal removal:** Only replay of undoable commands without a declared policy, and replay of tenant-wide or non-exempt `organization_id = null` records without unrestricted tenant-wide access, are removed. Normal `execute()` calls, non-undoable commands, trusted server-side `ctx.systemActor === true && !ctx.auth` invocations, all annotated commands (including default `employee` self-undo of own `adapter:activity`, `inbox_ops`, email visibility, and `warranty_claims` creations), unrestricted tenant admins with a concrete organization selected (`#2398`), soft-deleted and out-of-selection `directory.organizations.*` replay for unrestricted callers and in-scope org-restricted managers, tenant-less global superadmins on global (`tenantId = null, organizationId = null`) rows, and org-restricted owners self-replaying their own `organization_id = null` personal calendar channels continue working.

**Client and operator migration:** See the [upgrade note](../unreleased/2026-12-26-audit-replay-authorization.md) and [compatibility rationale](../../.ai/specs/2026-12-26-audit-replay-authorization.md#migration--backward-compatibility).

**Core-team sign-off:** Waiver granted by @kmrosiek ([PR #14782 waiver acknowledgment](https://github.com/open-mercato/open-mercato/pull/14782#issuecomment-8203129055)). The implementing PR carries the `security` label per `BACKWARD_COMPATIBILITY.md`.
