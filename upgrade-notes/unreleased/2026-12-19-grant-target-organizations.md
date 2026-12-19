---
pr: 13398
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Grant checks cover the target organizations (#13398)

Staff administrators can grant a feature only where they hold it themselves. The check now evaluates every organization the role or user ACL applies to; previously it evaluated the organization the request ran in. The same rule applies when assigning roles, creating API keys, editing or deleting a user, undoing those changes, and resolving the administrator behind an SSO configuration.

**Operators.** Administrators whose features differ between organizations can now receive HTTP 403 for grants that reach an organization where they lack the feature. For an ACL without an organization restriction, the administrator needs the feature through an unrestricted role or override. Give such administrators the missing feature in the target organization, or let a broader administrator make the change. Check that the administrator behind each SSO configuration holds the features of the mapped roles in the organizations of those roles, because sign-in is refused otherwise. Existing grants are not changed, so review them if you delegate ACL management per organization.

**Module authors.** `assertActorCanGrantAcl` accepts an optional `grantee: 'role' | 'user'`, and `RbacService.loadAcl` / `loadAclWithEntityManager` accept an optional `tenantWide` scope flag. Existing calls compile unchanged. An `rbacService` replacement should honour `tenantWide` by leaving out roles limited to specific organizations.

No database migration is required.
