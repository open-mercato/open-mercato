---
issue: 13885
---

## Auth reserved module-declared role names and seeded-role ACL sync binding (#13885)

Database migration: `packages/core/src/modules/auth/migrations/Migration20261223163000_auth_role_seeded_key.ts` adds nullable `roles.seeded_key` with partial unique index `roles_tenant_seeded_key_unique` on `(tenant_id, seeded_key) WHERE seeded_key IS NOT NULL AND deleted_at IS NULL`, and backfills only the three built-in bootstrap roles (`superadmin`, `admin`, `employee`).

**Security change.** Previously, only `superadmin` and `admin` were reserved when creating or renaming roles via `POST/PUT /api/auth/roles`, while `syncDefaultRoleAcls`, `syncCustomRoleAcls` (`mercato auth sync-role-acls`), and post-migration `applyNewModuleDefaultRoleFeatures` (`moduleRoleFeatureLedger`) resolved roles by `roles.name`. A role manager without `auth.acl.manage` could create a custom role matching a module-declared role name (such as `owner` or `manager`), assign it to themselves, and receive that module's default features on the next role sync.

- **Role creation and rename reservation:** `auth.roles.create` (including redo), `auth.roles.update` (rename and undo), and `auth.roles.delete` undo for unseeded roles now refuse every role name declared in enabled modules' `setup.defaultRoleFeatures` as well as the built-in bootstrap roles (`superadmin`, `admin`, `employee`), case- and whitespace-insensitively (`400` / `auth.roles.errors.nameReserved`).
- **Seeded-role identity binding:** `ensureRoles` / `setupInitialTenant` now stamps `roles.seeded_key` on newly created seeded roles and refuses to adopt an existing unseeded role occupying the same name. `syncDefaultRoleAcls`, `syncCustomRoleAcls`, and `applyNewModuleDefaultRoleFeatures` resolve roles exclusively by `seeded_key` (never by mutable `roles.name`), so automatic feature syncs never write permissions into a user-created custom role. Seeded roles also cannot be moved across tenants (`auth.roles.errors.seededRoleTenantMoveBlocked`).

**Module authors.** Any custom module role that should receive `defaultRoleFeatures` grants must be provisioned through `ensureRoles(em, { tenantId, roleNames: [...] })` (as `wms` does) rather than inserted as an unseeded custom role.

**Operators.** After running `yarn db:migrate`, audit existing tenants for any unseeded custom roles (`seeded_key IS NULL`) whose names collide with module-declared roles (for example `owner`, `manager`, `operator`, `supervisor`, `engineer`):

```sql
SELECT r.id, r.tenant_id, r.name, r.seeded_key, r.created_at, a.features_json
FROM roles r
LEFT JOIN role_acls a ON a.role_id = r.id AND a.tenant_id = r.tenant_id AND a.deleted_at IS NULL
WHERE r.deleted_at IS NULL
  AND r.seeded_key IS NULL
  AND lower(trim(r.name)) IN ('superadmin', 'admin', 'employee', 'owner', 'manager', 'operator', 'supervisor', 'engineer');
```

- Remove or rename any unauthorized custom roles found by this audit.
- If a pre-existing tenant legitimately seeded custom module roles (such as WMS `operator` or `supervisor`) before this upgrade and should continue receiving automatic `sync-role-acls` updates for those specific verified role IDs, bind them explicitly by primary key after reviewing their holders and ACLs:

```sql
-- Replace <verified-role-uuid> and <role-key> only after confirming the role and its holders are legitimate.
UPDATE roles
SET seeded_key = '<role-key>',
    updated_at = now()
WHERE id = '<verified-role-uuid>'
  AND deleted_at IS NULL
  AND seeded_key IS NULL;
```

Then run `yarn mercato auth sync-role-acls --tenant <tenant-id>` to apply the newly bound role's declared module defaults immediately (advancing `updated_at` also ensures subsequent `mercato auth sync-role-acls --if-changed` runs see the updated role watermark).
