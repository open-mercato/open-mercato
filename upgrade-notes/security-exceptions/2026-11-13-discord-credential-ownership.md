---
pr: 12784
surface: "Discord credential validation and signed interaction routing"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-06-19-discord-communication-channel-integration.md
---

## Discord credential ownership and routing (2026-11-13, #12784)

Credentials must belong to one application, and each signed interaction must resolve to one channel. Retaining token-only validation or dispatching an ambiguous interaction would preserve the authorization flaw.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9437). The [Discord spec](../../.ai/specs/2026-06-19-discord-communication-channel-integration.md#migration--backward-compatibility--credential-ownership-and-routing-9018) records the client and operator migration.
