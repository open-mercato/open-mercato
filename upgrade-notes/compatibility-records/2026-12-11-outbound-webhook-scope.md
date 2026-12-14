## Outbound webhook delivery scope (#9524)

Outbound dispatch uses the event envelope to identify the tenant and organization authorized by the producer. Event IDs and payloads stay stable. A tenant inferred from database context alone cannot authorize outbound delivery. Existing explicit tenant-wide producers retain their delivery contract.

The [Notifications read event policy](../../.ai/specs/implemented/SPEC-003-2026-01-23-notifications-module.md#read-event-audience) restricts outbound `notifications.read` delivery to the persisted organization. Personal reads have no external audience. Previously, matching endpoints in every organization of the tenant could receive the recipient and notification IDs. Single and bulk reads retain the internal event and payload. This record does not attest to deployment-specific subscription inventories or maintainer sign-off.

[Owner inventory](../../.ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md#wildcard-producer-compatibility) · [Operator migration](../unreleased/2026-12-11-outbound-webhook-scope.md)
