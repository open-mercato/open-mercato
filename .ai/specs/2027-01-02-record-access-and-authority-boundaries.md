# Record access and authority boundaries

**Status**: Implementation under review

**Date**: 2027-01-02

## TLDR

Apply the access and authority rules that each module already has to the remaining paths that did not ask for them: live events, files, workflow publishing, encryption settings, search answers, credentials and money. Every rule is enforced on the server, on the locked row where a decision can race with a write, and a guard test keeps new paths from skipping it. The only database migration adds an index.

## Overview and problem

A rule is only as strong as the path that forgets it. Several features had a correct rule on the main path and a second path to the same data or the same power without it. This change closes those paths by reusing the existing rule, and does not introduce new permission concepts.

## Proposed solution

| Area | Server rule |
| --- | --- |
| Portal live events | An event reaches a customer only when it names that customer as a recipient. An event meant for everybody in an organization must declare `portalAudience: 'organization'`. |
| Workflow definitions | An action that changes which workflow runs follows an author and grant rule. Publishing, resetting, deleting and disabling need the author or a holder of `workflows.definitions.grant_features`. Changing the content needs the author, or a holder who saves it with a declared grant. Changing a shipped or author-less workflow and reusing the ID of somebody else's removed workflow need the permission. |
| Workflow and business rule actions | An action runs only while the account it acts for is active. A service or agent identity of the same tenant counts as active until it is deleted. A function that a module registers for `EXECUTE_FUNCTION` receives the recorded user ID and applies its own checks. |
| Files on records | A file attached to a task, project, time entry, report, contact, deal or customer interaction follows the visibility of that record. Exporting or erasing the personal data of a person covers the files of their activities and interactions too. |
| Raw storage objects | Raw storage routes do not list, read, sign, publish, replace or delete objects that belong to attachments. The attachments API owns them. |
| Encryption settings | The settings of audit tables follow the module's declaration only, also in decryption and key rotation. A hash column must be one the module declares for exactly that field. Each change is logged. |
| Custom entity access | Lowering `accessRestricted`, and deactivating or deleting a restricted entity, needs the `manage` permission for its records. The decision is made on the locked row. |
| Search answers | `search_get` returns the fields a module declares as `searchable` or `returnable`, never credentials, digests or excluded fields. Credentials and digests are not indexed either. The text of sales notes and the addresses of sales documents are left undeclared on purpose, so `search_get` does not return them. |
| Personal API keys | Creating one is a logged command. Changing the password of a user revokes the keys that act as that user. |
| Login tokens | A caller can only issue a token for a user it may manage, and the exchange checks this again. |
| Warranty claims from the portal | Warranty dates come from the customer's own order. A withdrawal is decided on the locked claim. |
| Form invitations | One personal invitation starts one submission. Revocation and expiry are checked in the transaction that starts, saves, uploads or submits. |
| Payments | The currency of a payment and of each allocation matches the order it names, on create, update, undo and redo. An order keeps its currency while it has payments or allocations in another one. |
| Collaboration server | A message may consist of at most 16,384 fragments. |
| Dashboard AI | Prompts and digests are limited per user, across the sessions and API keys of that user. |
| Example payment providers | They are not registered in production unless an operator enables them. |
| Imported AI chats | File previews are limited to inline raster images and the application's own attachment addresses. |

The rules for agent runs are in the Enterprise specification [Agent run content and web access](enterprise/agent-orchestrator/2027-01-02-agent-run-content-and-web-access.md).

## Architecture and data models

- `EventDefinition.portalAudience?: 'recipients' | 'organization'` and the helper `isOrganizationWidePortalEvent` live in `@open-mercato/shared/modules/events`. Payloads may carry `portalRecipientUserIds`, which only the portal stream reads, so staff delivery does not change. The portal stream removes all recipient fields from what it sends to the browser.
- Attachment owners resolve access through `data/attachment-access.ts`. Resolvers may implement an optional `prefetch` hook that loads the owners of a batch. It warms a cache and never grants access.
- `attachmentRawObjectGuard` is a new DI service of the attachments module. Raw storage routes ask it which keys belong to attachments and answer `503` when the check itself fails. It looks keys up by `lower(storage_path)`, which an expression index serves. The migration builds that index concurrently.
- `workflows.definitions.publish`, `workflows.definitions.reset_to_code`, `entities.encryption_maps.upsert`, `api_keys.personal_keys.create` and `webhooks.webhooks.{create,update,delete}` are logged commands. Customizing a shipped workflow runs `workflows.definitions.update`. The log holds names and identifiers, never secrets, hashes, header values or destinations.
- `CommandHandler.toRecoveryResult` is an optional hook. It decides which part of a result the command bus keeps for write recovery, so that secrets and decrypted records are not stored there.
- `resolveActiveStaffActorId` in the auth module decides whether background work may still run under a recorded identity.
- The upgrade action `audit_logs.restore-encryption` switches audit encryption on again in a tenant where it was switched off. An administrator starts it. It does not rewrite stored entries.
- No table or column changes. One migration adds the index `attachments_storage_path_lower_idx`.

## API contracts

| Route | Change |
| --- | --- |
| Portal event stream | Events without a recipient are not delivered unless they declare the organization audience. |
| `POST /api/workflows/definitions`, `PUT` and `DELETE .../[id]`, `POST .../[id]/publish`, `.../customize`, `.../reset-to-code` | `403` with `WORKFLOW_EXECUTION_AUTHOR_REQUIRED` or `WORKFLOW_GRANT_FEATURE_REQUIRED`. `DELETE` and disabling are refused only when another workflow would run in its place. |
| `POST /api/ai_assistant/session-key` | `401` when the session that asks for the key has ended. |
| `POST /api/entities/encryption` | `400` with `encryption_settings_locked` or `encryption_hash_field_not_allowed`. `GET` returns the additional `hashFields`. |
| `POST`/`DELETE /api/entities/entities`, `POST /api/entities/definitions.batch` | `403` with `entity_restriction_manage_required`. |
| `/api/storage-providers/**` object routes | `403` for attachment objects, `503` when the check is unavailable. Listings omit such objects, so a page can hold fewer entries than requested. |
| `POST /api/attachments/partitions` | `409` for the codes `uploads` and `storage`, which the raw storage routes use. |
| `POST /api/auth/login-tokens` | `403` for a user the caller may not manage. |
| `POST /api/warranty_claims/portal/claims` | `purchaseDate` and `warrantyMonths` are still accepted and kept as unverified notes for staff. They no longer set the entitlement. |
| `POST /api/sales/payments`, `PUT /api/sales/payments`, `PUT /api/sales/orders` | `400` when the currencies of an order and its payments would differ. `409` when the payment moved to another order in the meantime. |
| `PATCH /api/forms/public/submissions/[id]`, `POST .../attachments` | `410` when the invitation was revoked or has expired. |
| Dashboard AI routes | Above 20 requests per minute and user, prompts get `429` and insights answer `200` without the digest. Configurable with `RATE_LIMIT_DASHBOARDS_AI_PROMPT_*` and `RATE_LIMIT_DASHBOARDS_AI_DIGEST_*`. |

## Migration & Backward Compatibility

Every item below narrows who can do something, or what an answer contains. A bridge that kept the former behavior next to the new one would keep the access that the rule removes, so there is none. The [security exception record](../../upgrade-notes/security-exceptions/2027-01-02-record-access-and-authority-boundaries.md) lists the surfaces. Operators and module authors follow the [upgrade note](../../upgrade-notes/unreleased/2027-01-02-record-access-and-authority-boundaries.md).

Additive and unchanged: event IDs, route URLs and methods, DI keys, ACL feature IDs, tables and columns, and the request shapes of all routes above.

Existing data is not corrected. Claims that already carry dates stated by a customer, payments that already differ from their order, and encryption maps saved earlier stay as they are. The upgrade note says what to review.

## Risks and verification

| Risk | Severity | Affected area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| A third-party module broadcasts a portal event without a recipient and its customers stop receiving it | Medium | Portal live updates | The server logs a warning once per event ID and process, and the upgrade note shows both ways to declare the audience | Pages of that module refresh only on reload until it is updated |
| A new route, event, file owner or search entity skips its rule | High | All modules | Guard tests enumerate portal broadcast events with their recipient field, workflow definition writers, staff attachment owners, raw storage routes, search configurations, direct key creation in routes and dashboard AI routes | Modules outside this repository do not run these tests |
| A decision races with a write | High | Forms, claims, sales, workflows, sign-in | Invitations, claims, orders, definitions and sessions are locked and read again inside the writing transaction | Two writers on one record wait for each other |
| A check cannot run | Medium | Files, storage, keys, dashboards | File, storage and key checks refuse. Only the dashboard rate limit lets a request through when its store is down | An outage of a dependency refuses legitimate requests |

Integration coverage: `TC-WF-090`, `TC-STAFF-15228`, `TC-CRM-12250` (files of private e-mails), `TC-ATT-042` (attachment objects on the raw storage routes), `TC-ATT-12644` (reserved partition codes), `TC-ENTITIES-017`, `TC-ENTITIES-018`, `TC-APIKEY-15228`, `TC-AUTH-LOGIN-TOKEN-001`, `TC-WC-044`, `TC-FORMS-INV-016` and `TC-SALES-15228`. `search_get` has no HTTP route of its own and is covered by `ai-tools.get.test.ts` against the real module configurations.

## Final Compliance Report

- Every new query is scoped by tenant, and by organization where the record belongs to one. The lookup of raw storage keys leaves the organization out on purpose, because a copied attachment keeps the path of its source.
- No ACL feature, event ID, route, table or column is added or renamed. The narrowed surfaces are listed in the security exception record, which needs the acknowledgment of a named core-team member.
- Refusals use the existing status codes, and their texts exist in all five locales.
- Domain writes run through commands. The commands added here are logged, and none of them stores a secret.

## Changelog

- 2027-01-02: Initial implementation.
