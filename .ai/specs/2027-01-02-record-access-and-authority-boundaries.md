# Record access and authority boundaries

**Status**: Implementation under review

**Date**: 2027-01-02

## TLDR

Apply the access and authority rules that each module already has to the remaining paths that did not ask for them: live events, files, workflow publishing, encryption settings, search answers, credentials and money. Every rule is enforced on the server, on the locked row where a decision can race with a write, and a guard test keeps new paths from skipping it. There is no database migration.

## Overview and problem

A rule is only as strong as the path that forgets it. Several features had a correct rule on the main path and a second path to the same data or the same power without it. This change closes those paths by reusing the existing rule, and does not introduce new permission concepts.

## Proposed solution

| Area | Server rule |
| --- | --- |
| Portal live events | An event reaches a customer only when it names that customer as a recipient. An event meant for everybody in an organization must declare `portalAudience: 'organization'`. |
| Workflow definitions | Publishing, customizing and resetting a definition follow the same author and grant rule as editing it. Only holders of `workflows.definitions.grant_features` may change what a shipped or author-less workflow runs. |
| Workflow and business rule actions | An action runs only while the account it acts for is active. |
| Files on records | A file attached to a task, project, time entry, report or customer interaction follows the visibility of that record. |
| Raw storage objects | Raw storage routes do not list, read, sign, publish, replace or delete objects that belong to attachments. The attachments API owns them. |
| Encryption settings | The settings of audit tables follow the module's declaration only. A hash column must be one the module declares for exactly that field. Each change is logged. |
| Custom entity access | Lowering `accessRestricted` needs the `manage` permission for the records of that entity. |
| Search answers | `search_get` returns the fields a module declares as searchable, never credentials, digests or excluded fields. |
| Personal API keys | Creating one is a logged command. Changing the password of a user revokes the keys that act as that user. |
| Login tokens | A caller can only issue a token for a user it may manage, and the exchange checks this again. |
| Warranty claims from the portal | Warranty dates come from the customer's own order. A withdrawal is decided on the locked claim. |
| Form invitations | One personal invitation starts one submission. Revocation and expiry are checked in the same transaction. |
| Payments | The currency of a payment matches its order on create, update, undo and redo. An order keeps its currency while it has payments in another one. |
| Collaboration server | A message may consist of at most 16,384 fragments. |
| Dashboard AI | Prompts and digests are limited per user. |
| Example payment providers | They are not registered in production unless an operator enables them. |
| Imported AI chats | File previews are limited to inline raster images and the application's own attachment addresses. |

### Agent runs (Enterprise)

| Area | Server rule |
| --- | --- |
| Run content | The input, output, tool payloads, errors and files of a run are shown to the caller who started it and to holders of `agent_orchestrator.trace.view_content`. Others see metadata. |
| Web access of a run | After a run read workspace data, it can no longer search the web, and it can fetch only links from its earlier searches or hosts on the allowed domains list. |
| Agent tokens | They work only while the agent is enabled and not deleted. |

One function in `lib/access/runContentAccess.ts` decides, and one in `lib/access/runContentRedaction.ts` blanks the fields. The columns come from the encryption map, so a newly encrypted column is hidden as well. Hidden fields are `null`, and the record carries `contentRedacted: true`.

## Architecture and data models

- `EventDefinition.portalAudience?: 'recipients' | 'organization'` and the helper `isOrganizationWidePortalEvent` live in `@open-mercato/shared/modules/events`. Payloads may carry `portalRecipientUserIds`, which only the portal stream reads, so staff delivery does not change.
- Attachment owners resolve access through `data/attachment-access.ts`. Resolvers may implement an optional `prefetch` hook that loads the owners of a batch. It warms a cache and never grants access.
- `attachmentRawObjectGuard` is a new DI service of the attachments module. Raw storage routes ask it which keys belong to attachments and answer `503` when the check itself fails.
- `workflows.definitions.publish`, `entities.encryption_maps.upsert`, `api_keys.personal_keys.create` and `webhooks.webhooks.{create,update,delete}` are logged commands. The log holds names and identifiers, never secrets, hashes, header values or destinations.
- `resolveActiveStaffActorId` in the auth module decides whether background work may still run under a recorded identity.
- No table or column changes.

## API contracts

| Route | Change |
| --- | --- |
| Portal event stream | Events without a recipient are not delivered unless they declare the organization audience. |
| `POST /api/workflows/definitions`, `PUT .../[id]`, `POST .../[id]/publish`, `.../customize`, `.../reset-to-code` | `403` with `WORKFLOW_EXECUTION_AUTHOR_REQUIRED` or `WORKFLOW_GRANT_FEATURE_REQUIRED`. |
| `POST /api/entities/encryption` | `400` with `encryption_settings_locked` or `encryption_hash_field_not_allowed`. `GET` returns the additional `hashFields`. |
| `POST`/`DELETE /api/entities/entities`, `POST /api/entities/definitions.batch` | `403` with `entity_restriction_manage_required`. |
| `/api/storage-providers/**` object routes | `403` for attachment objects, `503` when the check is unavailable. Listings omit such objects, so a page can hold fewer entries than requested. |
| `POST /api/auth/login-tokens` | `403` for a user the caller may not manage. |
| `POST /api/warranty_claims/portal/claims` | `purchaseDate` and `warrantyMonths` are still accepted and kept as unverified notes for staff. They no longer set the entitlement. |
| `POST /api/sales/payments`, `PUT /api/sales/payments`, `PUT /api/sales/orders` | `400` when the currencies of an order and its payments would differ. |
| Agent run, proposal, evaluation, context bundle, guardrail check and execution routes | Content fields can be `null` with `contentRedacted: true`. Downloads, re-runs and exports return `403` with `run_content_forbidden`. |
| Dashboard AI routes | `429` above 20 requests per minute and user, configurable with `RATE_LIMIT_DASHBOARDS_AI_PROMPT_*` and `RATE_LIMIT_DASHBOARDS_AI_DIGEST_*`. |

## Migration & Backward Compatibility

Every item below narrows who can do something, or what an answer contains. A bridge that kept the former behavior next to the new one would keep the access that the rule removes, so there is none. The [security exception record](../../upgrade-notes/security-exceptions/2027-01-02-record-access-and-authority-boundaries.md) lists the surfaces. Operators and module authors follow the [upgrade note](../../upgrade-notes/unreleased/2027-01-02-record-access-and-authority-boundaries.md).

Additive and unchanged: event IDs, route URLs and methods, DI keys, ACL feature IDs, the database schema, and the request shapes of all routes above.

Existing data is not corrected. Claims that already carry dates stated by a customer, payments that already differ from their order, and encryption maps saved earlier stay as they are. The upgrade note says what to review.

## Risks and verification

| Risk | Mitigation |
| --- | --- |
| A third-party module broadcasts a portal event without a recipient and its customers stop receiving it | The server logs a warning once per event, and the upgrade note shows both ways to declare the audience |
| A new route, event, file owner or search entity skips its rule | Guard tests enumerate portal broadcast events, workflow definition writers, staff attachment owners, raw storage routes, agent run routes, search configurations, direct key creation in routes and dashboard AI routes |
| A decision races with a write | Invitations, claims, orders, definitions and sessions are locked and read again inside the writing transaction |
| A check cannot run | File, storage and key checks refuse. Only the dashboard rate limit lets a request through when its store is down |

Integration coverage: `TC-WF-090`, `TC-STAFF-060`, `TC-ENTITIES-017`, `TC-ENTITIES-018`, `TC-APIKEY-011`, `TC-AUTH-LOGIN-TOKEN-001`, `TC-WC-044`, `TC-FORMS-INV-016`, `TC-SALES-061` and `TC-AGENT-TRACE-012`.

## Changelog

- 2027-01-02: Initial implementation.
