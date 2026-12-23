# Customer interaction update attribution (#13211)

Status: implemented candidate; Emergency Security Exception record and upgrade note included.

## TLDR and Overview

Preserve non-email CRM interaction authors (`authorUserId`) during ordinary updates via `customers.interactions.update` and the legacy `customers.activities.update` bridge. Only an authenticated non-API-key superadmin may explicitly change or clear `authorUserId` on non-email interactions. Email interactions remain governed by `ensureInteractionPrivacyChangeAccess`. No schema, configuration, dependency, or discovery changes are required.

## Problem Statement

`PUT /api/customers/interactions` (and the legacy `PUT /api/customers/activities` adapter) dispatches `customers.interactions.update`. While `customers.interactions.create` already restricts explicit author selection to non-API-key superadmins through `normalizeAuthorUserId`, the update path previously copied any caller-supplied `authorUserId` onto non-email interactions for any user or API key holding update permission (CWE-863 / CWE-915). `customers.comments.update` already enforces the non-key superadmin restriction (#8759 / PR #8782).

## Proposed Solution and Architecture

Keep the existing API routes, request/response schemas, tenant/organization guards, scoped user-reference checks (`requireInteractionUsersInScope`), `ownerUserId` assignment, email privacy guard (`ensureInteractionPrivacyChangeAccess`), optimistic locking, audit snapshots, and undo/redo paths intact.

In `customers.interactions.update`:

- Compute `canReassignAuthor = interaction.interactionType === 'email' || (ctx.auth?.isSuperAdmin === true && ctx.auth.isApiKey !== true)`.
- Apply `interaction.authorUserId = parsed.authorUserId` only when `canReassignAuthor && parsed.authorUserId !== undefined`.
- Ordinary staff users, regular API keys, and API keys with superadmin privileges keep their ability to edit interaction fields (`title`, `body`, `ownerUserId`, schedule, custom fields, etc.), while any supplied `authorUserId` on a non-email interaction leaves the stored `authorUserId` unchanged (including `null` or historical/offboarded authors).
- Non-API-key superadmins retain explicit attribution correction to an active same-tenant user or explicit `null` clearing, subject to `requireInteractionUsersInScope`.
- Email interactions continue to be governed by `ensureInteractionPrivacyChangeAccess` without altering email ownership/privacy rules.

## Data Models and API Contracts

No entity, migration, route URL, HTTP method, permission, or response-schema changes. `PUT /api/customers/interactions` and `PUT /api/customers/activities` keep their existing request and response shapes. Supplied `authorUserId` values continue to pass tenant-scope validation (`requireInteractionUsersInScope`), rejecting foreign/deleted/missing users with HTTP `400` before any mutation. For non-email interactions, ordinary and API-key callers' valid `authorUserId` values are ignored rather than mutating attribution, while non-key superadmin sessions can reassign or clear `authorUserId`.

## Migration & Backward Compatibility

The STABLE command/API `authorUserId` update behavior on `PUT /api/customers/interactions`, `PUT /api/customers/activities`, and `customers.interactions.update` is intentionally narrowed for non-email interactions to match `customers.interactions.create` and `customers.comments.update` (#8759).

Retaining unauthorized `authorUserId` reassignment behind a compatibility bridge, flag, or toggle would leave the impersonation/attribution-tampering vulnerability exploitable throughout the deprecation window. Deprecation steps 1–3 are covered under the Emergency Security Exception in [upgrade-notes/security-exceptions/2026-12-22-customer-interaction-author-attribution.md](../../upgrade-notes/security-exceptions/2026-12-22-customer-interaction-author-attribution.md), paired with client and operator migration guidance in [upgrade-notes/unreleased/2026-12-22-customer-interaction-author-attribution.md](../../upgrade-notes/unreleased/2026-12-22-customer-interaction-author-attribution.md).

- **Clients:** Omit `authorUserId` during ordinary interaction/activity edits, and use an authenticated non-API-key superadmin session for intentional attribution corrections or clearing. `ownerUserId` updates remain unchanged.
- **Operators:** Existing stored interaction rows are untouched. Operators investigating historical attribution anomalies should cross-check audit logs and independent activity records, since prior updates could overwrite `authorUserId`.

## Implementation and Coverage

1. Guard `interaction.authorUserId` writes in `packages/core/src/modules/customers/commands/interactions.ts` using `canReassignAuthor`.
2. Unit regressions in `packages/core/src/modules/customers/commands/__tests__/interactions.userScope.test.ts` cover ordinary users, regular API keys, superadmin API keys, unattributed (`null`) interactions, legacy `activities.update`, non-key superadmin reassignment and clearing, and undo restoration.
3. Integration coverage in `packages/core/src/modules/customers/__integration__/TC-CRM-7531-interaction-user-scope.spec.ts` exercises both canonical `/api/customers/interactions` and legacy `/api/customers/activities` updates for ordinary vs. non-key superadmin callers, foreign/missing user rejection, and `ownerUserId` parity.
4. Record-access integration coverage in `packages/core/src/modules/customers/__integration__/record-access/TC-CRM-7700-interaction-recency-record-access.spec.ts` uses the scoped non-key superadmin session when intentionally reassigning/clearing `authorUserId` on calls.

## Risks & Impact Review

- **High:** Keeping unauthorized reassignment behind a bridge or toggle would preserve attribution spoofing; closed directly under the Emergency Security Exception.
- **Medium:** Callers or tests relying on non-superadmin `PUT /api/customers/interactions` or `PUT /api/customers/activities` to change `authorUserId` will now see the original author preserved; `TC-CRM-7531` and `TC-CRM-7700` were audited and updated, and no UI component sends `authorUserId` on update.
- **Low:** Email interactions preserve existing `ensureInteractionPrivacyChangeAccess` rules without regression.

## Changelog

- 2026-12-22: Documented guarded non-email CRM interaction update attribution, Emergency Security Exception rationale, migration guidance, and unit/integration coverage for #13211 (carrying forward #13411).
