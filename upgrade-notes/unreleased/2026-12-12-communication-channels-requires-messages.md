---
pr: 11776
---

## Communication Channels now requires the Messages module (#11776)

`communication_channels` declares `requires: ['messages']`. Outbound send and inbound ingest already executed `messages.messages.compose`, so an app that enabled the hub without `messages` passed `yarn generate` and then failed on the first email with `Command handler not registered for id messages.messages.compose`. `yarn generate` now stops with `Module "communication_channels" requires: messages`. Enable `messages` in `src/modules.ts` alongside the hub; apps that already enable both are unaffected.

No database migration. Apps that already enable both modules are unchanged.
