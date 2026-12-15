---
pr: 9437
surface: Discord credential validation and signed interaction routing
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-06-19-discord-communication-channel-integration.md
---

## Discord credential ownership and routing (2026-11-13)

Credentials must belong to one application, and each signed interaction must resolve to one channel. Retaining token-only validation or dispatching an ambiguous interaction would preserve the authorization flaw.

The [Discord spec](../../.ai/specs/2026-06-19-discord-communication-channel-integration.md#migration--backward-compatibility--credential-ownership-and-routing-9018) records the client and operator migration. Named maintainer approval is pending.
