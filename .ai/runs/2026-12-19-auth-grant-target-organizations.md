# Grant checks cover the target organizations

Source doc: .ai/specs/2026-11-26-auth-current-grant-ceilings.md

## Goal

Authorize role, ACL and API-key grants in every organization where they take effect.

## Scope

- `auth/lib/grantChecks.ts`: check requested features per target organization, in addition to the existing check.
- `auth/services/rbacService.ts`: optional `tenantWide` scope flag on the ACL loaders.
- Callers that check a per-user ACL pass `grantee: 'user'`.

## Non-goals

- Replacing `auth.orgId` in other routes.
- Changing which organization route guards evaluate.

## Risks

Administrators with different features per organization can receive new 403 responses. The change only narrows what is accepted.

## Progress

PR: #13398

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix

- [x] 1.1 Check features in each target organization
- [x] 1.2 Unit and integration tests
- [x] 1.3 Spec, upgrade note and security exception record
