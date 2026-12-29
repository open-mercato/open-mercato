---
spec: .ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md
---

## Outbound webhook custom header privacy

Clients without `webhooks.secrets` for the webhook organization now receive
`••••••••` for every custom header value, including existing headers with
ordinary names. Header names and the JSON shape stay the same.

For unrelated edits, omit `customHeaders` or send the returned markers unchanged.
When changing the URL, replace each value or remove the header. Send
`customHeaders: null` to remove all headers. Retaining stored values on a new
destination requires `webhooks.secrets`. No database migration is needed.
