---
pr: 10460
spec: .ai/specs/2026-11-26-message-action-link-policy.md
---

## Message-supplied action links (#3487)

Message composers must use relative destinations for action links, such as `/backend/messages`, `./details`, or `#details`. Action placeholders remain supported, and their values are URL-encoded during execution. Modules can continue to declare their own message-type and object-type action links under the existing rules.

**Client migration.** Replace off-origin links in message action data with relative destinations. Use the message body for external links that recipients should be able to open. Previously saved message actions with an off-origin destination fail when executed. Replace the destination in existing drafts before sending them.

**Operator migration.** This change requires no deployment settings or database migration. Previously sent messages remain stored. Send a replacement message if a recipient needs a corrected action.

**Compatibility.** The compose, draft, and execute API shapes stay the same. The Emergency Security Exception for narrowing accepted destinations requires named maintainer approval. See the [security exception record](../security-exceptions/2026-11-26-message-action-link-policy.md) and [compatibility spec](../../.ai/specs/2026-11-26-message-action-link-policy.md).
