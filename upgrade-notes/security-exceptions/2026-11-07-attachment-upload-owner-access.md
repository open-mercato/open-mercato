---
pr: 8975
surface: "Generic attachment upload POST /api/attachments and AttachmentAccessAction (STABLE §7, §2)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Attachment uploads honor owner access resolvers (2026-11-07, #8891)

STABLE §7 and §2: the generic upload now evaluates the #6726/#6829 owner access resolvers with a new `create` action for the primary owner and every assignment, before storage and again at the commit boundary. A generic upload now returns the same not-found response as reads when a matching resolver denies it: a `documents:document` the caller cannot edit, a customer deal the caller cannot view, or a message the caller does not take part in. A deprecation bridge would keep accepting those uploads.

Named human maintainer waiver of deprecation steps 1–3 is pending. See the [upgrade guide](../unreleased/2026-11-07-attachment-upload-owner-access.md) and [compatibility rationale](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#generic-upload-create-action-2026-11-07-8891).
