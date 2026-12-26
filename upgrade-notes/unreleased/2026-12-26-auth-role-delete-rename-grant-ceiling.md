---
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Role delete and rename respect the actor's grant ceiling

No database migration.

- `DELETE /api/auth/roles` and a name change through `PUT /api/auth/roles` now return 403 when the role's ACL holds features, wildcards, organizations or super admin access the actor could not grant — the same check `PUT /api/auth/roles/acl` already applies.
- Super administrators and role managers whose own grants cover the role are unaffected. Updates that keep the role name are not gated.
- Delegated role managers who relied on removing or renaming stronger, unassigned roles must route those changes through an administrator whose grants cover the role.
