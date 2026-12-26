---
pr: 12784
spec: .ai/specs/implemented/SPEC-045d-communication-notification-hubs.md
---

## Message reactions respect message visibility (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #9894, closes #7671, #10388, #10390).**

`POST` and `DELETE /api/communication_channels/messages/:messageId/reactions[/reactionId]` now return the existing masked `404` when the caller cannot read the message. This closes the unreadable-message existence/mutation bypass. Senders and active recipients remain allowed; other channel operators need `messages.view`, an explicitly public external-conversation message, and live access to the channel thread. Personal mailbox ownership remains required. Accessible conflicts keep `409` with localized text; clients must use status codes rather than matching English diagnostic reasons. The selected organization governs the mutation, including when it differs from the user's home organization.

- **Operators:** review custom react-only roles and grant `messages.view` only to users intended to read public channel threads. No startup/configuration, architecture, or database migration is needed.
- **Compatibility:** preserving reactions on unreadable messages as a bridge would preserve the authorization bypass. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception.
