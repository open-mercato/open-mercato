---
pr: 13398
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Grant checks cover the target organizations (#13398)

Staff administrators can grant a feature only where they hold it themselves. In addition to the existing check in the organization the request runs in, they must now hold the feature in every organization the role or user ACL applies to. The same rule applies when assigning roles, creating API keys, editing or deleting a user, undoing those changes, resolving the administrator behind an SSO configuration, and using an API-key profile in a `CALL_OPEN_MERCATO` business rule.

**Operators.** Administrators whose features differ between organizations can now receive HTTP 403.

- A grant without an organization restriction (`null` or `['__all__']`) requires the feature through an unrestricted role or override. (An explicitly empty organization list `[]` is deny-all across roles and user overrides; see the companion note on empty role organization lists.)
- An API key is checked against the full reach of its roles, even when the key is bound to one organization. Use a role limited to that organization.
- To resolve a refusal, give the administrator the feature in all affected organizations, including the one they work in, or let a broader administrator make the change.
- Two unattended flows apply the rule to a stored administrator. SSO sign-in is refused when the administrator behind the configuration cannot grant the mapped roles or the user's current access. A `CALL_OPEN_MERCATO` rule fails when its author cannot grant the roles of the selected API-key profile. Review both before upgrading.
- Existing grants are not changed. Review them if you delegate ACL management per organization.

**Module authors.** `assertActorCanGrantAcl` accepts an optional `grantee: 'role' | 'user'`, and `RbacService.loadAcl` / `loadAclWithEntityManager` accept the optional scope flags `tenantWide` and `includeDeletedOrganization`. Existing calls compile unchanged. An `rbacService` replacement should honour `tenantWide` by leaving out roles limited to specific organizations.

No database migration is required.
