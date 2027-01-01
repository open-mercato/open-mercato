---
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Role ACL empty organization lists (`[]`) are deny-all everywhere

No database migration is required.

`RoleAcl.organizationsJson = []` now means **deny-all** uniformly across human users, super-admin resolution (`isGlobalSuperAdmin` / `sessionIntegrity`), principal eligibility, and API keys (including `keyIsSuperAdmin` in `@open-mercato/shared/lib/auth/server`). Previously, an empty allowlist contributed zero organizations to visibility aggregation but still projected features and super-admin authority into every organization reached through another role (and was treated as unrestricted for API keys).

**Operators.**

- Seeded default roles store `organizations_json = NULL` (unrestricted) and are unaffected.
- Any role explicitly saved with `organizations_json = '[]'` now grants zero organizations, zero features, and no super-admin access to both human users and API keys — matching the warning already shown in the ACL editor UI.
- If an existing role (for human users, super-admin accounts, or API keys) was stored with `organizations_json = '[]'` with the intent of allowing all organizations (or inheriting an API key's own organization binding), update it via **Roles → Access Control → Allow all organizations** (persists `NULL`) or select the intended organizations explicitly.
- You can locate affected rows before upgrading with: `SELECT id, role_id, tenant_id, is_super_admin FROM role_acls WHERE deleted_at IS NULL AND organizations_json::text = '[]';`
- RBAC cache keys are version-bumped (`rbac:scoped-admin-v2`, `rbac:delegated-v3`, `rbac:feature-organizations:scoped-admin-v3`) so stale pre-upgrade cache entries are not served.

**Module & client authors.**

- `roleAclAllowsOrganization` and `roleAclHasGlobalOrganizationScope` (`@open-mercato/core/modules/auth/services/roleOrganizationScope`) now return `false` for `organizationsJson: []` (including when `scope` is `null`), matching `roleAclGrantsPrincipalOrganization` and `installationSuperAdmin`.
- `PUT /api/auth/roles/acl` request and response shapes are unchanged; saving a role with `features: []` and concrete `organizations` remains allowed.
- `assertActorCanGrantAcl` retains its optional `grantee?: 'role' | 'user'` parameter for compatibility; both roles and per-user overrides now treat `organizations: []` as deny-all (effective in zero organizations).
