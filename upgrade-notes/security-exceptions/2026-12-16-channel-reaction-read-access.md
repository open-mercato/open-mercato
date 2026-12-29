---
pr: 12784
surface: "Communication Channels reaction mutation HTTP APIs (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/SPEC-045d-communication-notification-hubs.md
---

## Communication channel reaction message read access (2026-12-16, #12784)

STABLE §7: `POST` and `DELETE /api/communication_channels/messages/:messageId/reactions[/reactionId]` now require read access to the underlying message and return the existing masked `404` when the caller cannot read it. A compatibility bridge allowing reactions on unreadable messages would retain the existence/mutation authorization bypass.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9894, closes #7671, #10388, #10390). See the [upgrade notes](../unreleased/2026-12-16-channel-reaction-read-access.md) and [Communication & Notification Hubs spec](../../.ai/specs/implemented/SPEC-045d-communication-notification-hubs.md).
