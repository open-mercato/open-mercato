---
surface: "customers.email.linked and customers.email.visibility_changed browser SSE payloads in packages/core/src/modules/customers/events.ts (FROZEN §5)"
classification: FROZEN
waiver_by: "@pkarw"
spec: .ai/specs/implemented/2026-05-27-crm-email-integration.md
---

## CRM email browser SSE event audience scoping and payload projection (2026-12-23)

Broadcasting `customers.email.linked` and `customers.email.visibility_changed` organization-wide without `recipientUserId` scoping or `clientPayloadFields` projection leaked private CRM email metadata (`personId`, `interactionId`, `authorUserId`, `actorUserId`, and visibility transitions) over `/api/events/stream` to every authenticated staff user in the organization, including users not permitted to know a private email or correspondence exists (#13181). Retaining the unprojected browser payload or an org-wide bridge for unshared private links during a deprecation window would keep the cross-user privacy leak exploitable throughout deprecation.

Both event definitions now declare `clientPayloadFields: ['tenantId', 'organizationId', 'refreshId']` so browser SSE frames carry only scope and an opaque per-emission refresh token, while server-side subscribers continue receiving the complete payload. Unshared private `customers.email.linked` emissions now target `recipientUserId` to the mailbox owner and fail closed (`NO_EMAIL_BROWSER_RECIPIENT`) when owner or organization scope is missing. Shared emails, shared team mailboxes, shared conversations, and visibility transitions continue emitting projected organization-scoped refresh signals. Browser listeners must refetch via authorized CRM APIs instead of reading removed fields from the SSE frame; see the [upgrade note](../unreleased/2026-12-23-crm-email-browser-event-scoping.md).

Deprecation steps 1–3 are waived under the Emergency Security Exception by core-team maintainer `@pkarw` on 2026-12-23 (independent core-team PR review/approval remains required on the replacement PR). See the [upgrade note](../unreleased/2026-12-23-crm-email-browser-event-scoping.md) and [compatibility rationale](../../.ai/specs/implemented/2026-05-27-crm-email-integration.md#migration--backward-compatibility).
