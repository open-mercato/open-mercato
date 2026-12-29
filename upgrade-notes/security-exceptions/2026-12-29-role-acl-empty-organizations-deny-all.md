---
surface: "RoleAcl empty organization allowlist (`[]`) evaluation in RbacService, sessionIntegrity, and API-key identity resolution (STABLE §7, §9)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Role ACL empty organization lists (`[]`) are deny-all everywhere (2026-12-29)

`RoleAcl.organizationsJson = []` now evaluates as deny-all across feature projection, global super-admin checks, and API-key identity/ACL resolution. Previously, `roleAclAllowsOrganization`, `roleAclHasGlobalOrganizationScope`, and the API-key ACL/super-admin paths treated `[]` as globally unrestricted while organization visibility aggregation treated `[]` as deny-all, enabling an organization-scoped administrator to activate another role's features in their organization by adding that organization to an unrelated role.

Request, response, and database schemas are unchanged. Retaining a compatibility bridge that continues to project features, super-admin authority, or API-key access from `organizationsJson = []` would keep the cross-role privilege escalation and unintended API-key/super-admin exposure reachable throughout deprecation. A named core-team acknowledgment (`waiver_by`) is pending. See the [upgrade instructions](../unreleased/2026-12-29-role-acl-empty-organizations-deny-all.md).
