# Current grant ceilings for staff administration

## Scope

Apply the actor's existing grant ceiling to the current target when staff
administrators modify account authority or replace a role or user ACL.

## Authorization

- The staff user command checks the current roles and direct ACLs after the
  existing authorization-state locks. This applies to credential and email
  changes, activation changes, membership changes and deletion. Sensitive update
  undo and account-removing create undo use the same ceiling under replay locks.
- The role and user ACL commands check the stored ACL after taking the existing
  write lock and before persisting a replacement. The routes retain their
  existing checks on requested privileges.
- A granted feature must be held in every organization where the grant takes
  effect. Holding it in the organization the request runs in is not enough. An
  ACL without an organization restriction (`null` or `['__all__']`) requires the
  feature through an unrestricted role or override. An explicitly empty
  organization list (`[]`) is a deny-all scope for both roles and per-user
  overrides across all principals (human users, super-admin resolution, and API
  keys): it contributes zero organizations, zero features, and no super-admin
  authority, so it cannot activate through organizations granted by another role
  and keeps the single-org grant check.
- The reach of a role comes from the role itself. An API key bound to one
  organization is still checked against every organization its roles cover.
- ACL lists keep the ids of deleted organizations. Those are compared like live
  ones, because the deletion can be undone.
- `RbacService.loadAcl` and `loadAclWithEntityManager` accept an optional
  `tenantWide` scope flag that returns only the grants effective in every
  organization. `organizationId: null` still merges the features of all roles.
- Role deletion and role renaming check the role's stored ACL against the
  actor's ceiling after the role writer lock, the same check a role ACL
  replacement makes. Super administrators and actors whose grants cover the
  role are unaffected; saving a role without changing its name is not gated.
- User and role deletes use one canonical identifier for target authorization,
  mutation guards, and command execution. A query ID, a body ID, or matching
  IDs are accepted.
- Routine profile edits and existing system call paths keep their authorization
  model. The target tenant and organization remain part of each grant check.

## Migration & Backward Compatibility

Request and success response shapes stay compatible. Staff and ACL administrators
outside the current target's grant ceiling receive the established HTTP 403
response. Allowing the previous write alongside this check would preserve
unauthorized modification of the target. Similarly, treating `RoleAcl.organizationsJson: []`
as globally applicable for features, super-admin resolution, or API keys allowed
cross-role privilege escalation by adding an organization to an unrelated role;
a compatibility bridge would keep that escalation reachable throughout
deprecation. The change has no data migration. Operators with roles storing
`organizations_json = '[]'` that were intended to be unrestricted (including for
API keys or super-admin roles) should update them to `null` ("Allow all
organizations") or an explicit organization list. See the upgrade notes and the
security exceptions in the compatibility contract.

## Integration coverage

`TC-AUTH-current-grant-ceilings.spec.ts` exercises staff update and delete against
both role and direct grants, plus role and user ACL replacement with an actor
below the target's privileges. It verifies updates and role ACL replacement
within the actor's ceiling and uses a separately created tenant to confirm that
a denied cross-tenant update and delete leave the target record intact.

The command replay authorization suite covers the ceiling on sensitive user undo.
`roles.grant-ceiling.test.ts` covers role delete and rename above and within
the actor's ceiling, including super administrators and roles without an ACL.

`TC-AUTH-grant-target-organizations.spec.ts` covers user ACL, role ACL and role
assignment for an administrator whose features differ between organizations,
tenant-wide grants, and cross-role isolation when a role stores `organizations: []`.
`grantChecks.target-organizations.test.ts` and `rbacService.test.ts` cover the
same rules against the real `RbacService`, including inherited organizations,
deny-all empty organization lists for users, super-admin roles, and API keys.

`TC-AUTH-DELETE-TARGET-001.spec.ts` exercises both DELETE routes over HTTP
with query-only, body-only and matching identifiers. Missing delete permissions
and foreign-tenant targets are denied while the records remain unchanged.
Non-superadmin actors select a non-home organization. Conflicting query/body
identifiers are rejected before either target changes.
