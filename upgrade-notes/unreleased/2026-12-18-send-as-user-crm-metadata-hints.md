---
pr: 13194
spec: .ai/specs/2026-12-18-send-as-user-crm-metadata-hints/bug.md
---

## Send-as-user ignores CRM anchoring hints from HTTP callers (#13194)

**STABLE API behavior change under the Emergency Security Exception; deprecation steps 1-3 waived pending core-team acknowledgment on PR #13194.**

`POST /api/communication_channels/send-as-user` no longer honors the `crmPersonId` and `crmVisibility` keys in `channelMetadata`. They are dropped before the message is persisted, so they no longer attach the sent email to a CRM Person, set its timeline visibility, or pick the Person the outbound policies evaluate. Other `channelMetadata` keys are kept. The route URL, request schema and response schema are unchanged.

**What stops working, for whom.** An HTTP client that relied on `crmPersonId`/`crmVisibility` in send-as-user to place a sent email on a Person's timeline no longer gets a `CustomerInteraction` from that hint. Address matching and thread inheritance still link the email when they apply.

**Client migration.** Send CRM-anchored email through `POST /api/customers/people/{id}/emails`, which requires `customers.email.compose` and access to the Person. Server-side module code that calls the in-process `communicationChannelsSendAsUser` facade may still pass the hints, but must authorize the Person before doing so.

**Operator migration.** No settings, database migration or restart. Links stored before the upgrade keep their metadata. To look for past abuse, review outbound `MessageChannelLink` rows whose `channel_metadata` carries `crmPersonId` but that were not sent through the customers compose route.

See the [security exception record](../security-exceptions/2026-12-18-send-as-user-crm-metadata-hints.md) and the [spec](../../.ai/specs/2026-12-18-send-as-user-crm-metadata-hints/bug.md#migration--backward-compatibility).
