---
kind: compatibility-record
---

## Auth reserved module-declared role names and `roles.seeded_key` sync binding (2026-12-23)

Spec `.ai/specs/2026-12-23-auth-reserved-role-sync-binding.md`, implemented in PR #14187 (closes #13885).

| Surface | Change | Classification |
| --- | --- | --- |
| Database schema `roles.seeded_key` & `roles_tenant_seeded_key_unique` (§8) | Adds nullable `roles.seeded_key` (`text null`) and partial unique index on `(tenant_id, seeded_key) WHERE seeded_key IS NOT NULL AND deleted_at IS NULL`. Backfills only `superadmin` and `admin`; legacy `employee` and module roles remain `NULL` until audited and bound explicitly by primary key. | Additive |
| Role CRUD & replay (`POST/PUT/DELETE /api/auth/roles`, §7) | Endpoints and schemas preserved. Creating, renaming, or replaying unseeded roles into any enabled-module `defaultRoleFeatures` key (plus `superadmin`, `admin`, `employee`) returns `400` (`auth.roles.errors.nameReserved`); moving a seeded role across tenants returns `400` (`auth.roles.errors.seededRoleTenantMoveBlocked`); seeded-slot replay collisions return `409` (`auth.roles.errors.seededRoleSlotOccupied`). | Security tightening (additive errors) |
| Automatic role ACL sync (`setup-app.ts`, `moduleRoleFeatureLedger.ts`, §3) | Public export names and function signatures preserved. `syncDefaultRoleAcls`, `syncCustomRoleAcls`, and `applyNewModuleDefaultRoleFeatures` now match roles strictly by `seeded_key` rather than mutable `roles.name`, and `ensureRoles` never adopts pre-existing unseeded rows by name. | Security tightening (documented in upgrade notes) |
