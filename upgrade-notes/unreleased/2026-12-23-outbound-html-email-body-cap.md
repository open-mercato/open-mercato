---
pr: 14126
---

## Outbound HTML and plain-text email body limits tightened (#14126)

No database migration.

- `POST /api/communication_channels/send-as-user`, `POST /api/customers/people/[id]/emails`, and the `communicationChannelsSendAsUser` DI facade now cap outbound HTML email bodies at `100_000` characters (down from `200_000`) and plain-text email bodies (including plain text extracted from HTML via `htmlToText`) at `50_000` characters, returning HTTP `422` when exceeded.
- Callers sending HTML emails between `100_001` and `200_000` characters, or HTML whose extracted plaintext exceeds `50_000` characters (which previously failed downstream in `messages.messages.compose`), must trim payloads within these limits.
