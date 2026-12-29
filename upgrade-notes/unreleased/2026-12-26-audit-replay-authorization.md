---
spec: .ai/specs/2026-12-26-audit-replay-authorization.md
pr: 14782
---

## Fail-closed audit replay authorization & tenant-wide scope enforcement (#10694, #13937, #14782)

No database migration. Existing `action_logs` rows immediately inherit live `CommandHandler.replayAuthorization` policies on deploy.

Audit-log undo and redo now require the permission of the command being replayed, evaluated in the scope of the target record. Both changes below ship under the Emergency Security Exception, so there is no compatibility flag or config toggle:

### 1. Fail-closed `CommandHandler.replayAuthorization` requirement for undoable commands

`CommandBus` now enforces declarative `replayAuthorization` on every `undo` and `redo` (atomic, safe-recovery, and legacy paths) using live transactional RBAC in the target record's own tenant/organization scope. Any undoable or redoable command registered without `replayAuthorization` now fails closed with HTTP `403 Forbidden` for all authenticated users and API keys (including superadmins). Trusted server-side invocations with `ctx.systemActor === true && !ctx.auth`, normal `execute()` calls, and non-undoable commands (`isUndoable: false` or lacking both `undo` and `redo`) are unaffected.

- **Module & standalone app authors (migration).** Add a one-line `replayAuthorization` declaration to every custom undoable/redoable `CommandHandler` matching its route's `requireFeatures`:
  ```ts
  const handler: CommandHandler<MyInput, MyResult> = {
    id: 'my_module.items.update',
    replayAuthorization: { features: ['my_module.items.manage'] },
    // ...execute, undo, redo
  }
  ```
  - For split create/delete permissions where actors may undo their own creations with `create` while undoing others' requires `delete`, use `{ selfUndoFeatures: ['my_module.items.create'], undoFeatures: ['my_module.items.delete'], redoFeatures: ['my_module.items.create'] }`.
  - For tenant-wide commands (those writing records that belong to the whole tenant, such as tenant settings or role definitions), always add `tenantWide: true`. Do not rely on the `organizationId` stored on the audit row to express this.
  - For internal commands that must never be replayed by authenticated callers, declare `replayAuthorization: { deny: true }`.
  - For dynamic authorization without a static base feature, declare `replayAuthorization: { custom: true }` and implement `authorizeReplay()` covering both `undo` and `redo`.
- **Operators.** All built-in first-party undoable commands are annotated in this release. Before upgrading deployments with custom or third-party modules, audit any custom `registerCommand(...)` handlers with `undo` or `redo` and add `replayAuthorization` so authorized users do not receive `403` when clicking Undo/Redo.

### 2. Stricter `organization_id = null` and tenant-wide replay authorization

`isAuditReplayOrganizationAllowed` and `authorizeAuditReplayWithEntityManager` (`packages/core/src/modules/audit_logs/lib/replayAuthorization.ts`) now treat `organization_id = null` and tenant-wide audit rows as tenant-wide. Replaying them requires live unrestricted tenant-wide access (`resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted === true`) on both the audit-log feature and the target command's feature.

- **Who loses replay access:**
  - **Users without unrestricted access to the feature** (including users who hold the feature only through an organization-restricted role, even if another of their roles is unrestricted) can no longer undo or redo tenant-wide or non-exempt `organization_id = null` audit logs — including `auth.roles.*` and `tenantWide: true` settings (`feature_toggles.overrides.changeState`, `catalog.priceKinds.*`, `configs.date_locale.update`, `branding_profiles.profile.*`, `customers.settings.save_deal_status_vocabulary`, `customer_groups.groups.reorder`, `content.legal_documents.*`). This also applies to existing audit rows.
  - **Known boundary for `agent_orchestrator` tenant settings (`autoApprovalPolicy`, `otelExportSettings`, `traceCapturePolicy`, `webSearchSettings`):** These commands keep their `hasTenantWideFeatures` rule in `authorizeReplay()` (so an admin granted the required features across every live organization with a default organization can undo and redo, while partial-organization admins are denied with `403`). However, if an admin with explicit per-organization grants (`unrestricted: false`) has **no default organization** (`auth.orgId = null`), writes record `organization_id = null`, which the shared replay-authorization engine and audit layer treat as tenant-wide and reject unless the caller holds `unrestricted` access. (`agent_orchestrator.pricing.overrides.{create,retire}` always record a concrete organization UUID on non-legacy writes and are unaffected; legacy null-org pricing overrides remain superadmin-only.)
  - **Custom non-default roles using indirect dispatchers** that do not hold the underlying target command's feature (for example, holding `customers.email.compose` or `communication_channels.manage` without `messages.compose` via `sendAsUser`, or split-permission custom roles triggering cross-command inbox actions such as `customers/inbox-actions.ts` `create_contact` → `customers.companies.create`, `sales/inbox-actions.ts` `create_order` → `sales.quotes.create`, or `catalog/inbox-actions.ts` `create_product` → `catalog.{variants,prices}.create`) can no longer self-undo the underlying command. Default `superadmin`, `admin`, and `employee` roles are unaffected.
- **Who retains replay access:**
  - **Unrestricted tenant admins** with a concrete organization selected (`#2398`).
  - **Soft-deleted and out-of-selection `directory.organizations.*` replay** for unrestricted callers and in-scope organization-restricted managers (validated via recorded parent or direct/ancestor grant).
  - **Tenant-less global superadmins** replaying global (`tenantId = null, organizationId = null`) audit rows.
  - **Organization-restricted owners** self-replaying their own `organization_id = null` personal calendar channels (`communication_channels` calendar channel disconnect/delete).
  - **Default `employee` users** self-undoing their own `adapter:activity` CRM interactions (`customers.activities.manage`), own `inbox_ops` interactions (`customers.activities.manage` / `inbox_ops.replies.send`), own email visibility changes (`customers.email.compose`), and own `warranty_claims` creations (`warranty_claims.claim.create`).
- **Operators.** Review custom roles if any non-default role intentionally relies on undoing tenant-wide settings or indirect-dispatcher writes, and grant the target command's feature or unrestricted tenant-wide scope where appropriate. Undo/Redo buttons in Audit Logs, Version History, and the Last Operation banner continue to be gated by audit-log permissions (`audit_logs.{undo,redo}_{self,tenant}`) without pre-click per-command permission probes; clicking Undo or Redo without the underlying command permission now returns HTTP `403` with a clear translated error message and leaves data unchanged.

### 3. Deprecated `actorSubject.ts` import path

Canonical actor-subject matching helpers moved to `@open-mercato/shared/lib/commands/actor-subject`. The previous import path `@open-mercato/core/modules/audit_logs/lib/actorSubject` remains as a full re-export annotated with `@deprecated` (`earliest-removal=0.14.0`). Update downstream imports to `@open-mercato/shared/lib/commands/actor-subject`.

Deprecation steps 1–3 for the two security tightenings above are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-26-audit-replay-fail-closed.md) and [compatibility rationale](../../.ai/specs/2026-12-26-audit-replay-authorization.md#migration--backward-compatibility).
