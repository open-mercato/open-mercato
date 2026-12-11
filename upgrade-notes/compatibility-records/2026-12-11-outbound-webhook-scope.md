## Outbound webhook delivery scope (#9524)

Outbound dispatch uses the event envelope to identify the tenant and organization authorized by the producer. Event IDs and payloads stay stable. A tenant inferred from database context alone cannot authorize outbound delivery. Existing explicit tenant-wide producers retain their delivery contract.

The permitted outbound audience for organization-less `notifications.read` events remains under Notifications-owner review. This record carries no compatibility acceptance for that change. [Owner inventory](../../.ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md#wildcard-producer-compatibility) · [Operator migration](../unreleased/2026-12-11-outbound-webhook-scope.md)
