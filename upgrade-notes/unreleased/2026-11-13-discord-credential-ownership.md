---
pr: 12784
spec: .ai/specs/2026-06-19-discord-communication-channel-integration.md
---

## Discord credential ownership and ambiguous routing (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #9437).**

Discord connections now require the bot token, application ID and public verification key to belong to the same application. Clients receive field validation errors for mismatched credentials. Existing custom `DiscordRestClient` overrides must implement the new optional `getCurrentApplication` lookup using authenticated application metadata; omitting it fails credential validation closed.

Operators must audit existing Discord connections for mismatched credentials and duplicate active channels for one application. Signed interactions matching multiple channels now return HTTP 401 without acknowledgement or queued work. Remove or deactivate duplicate connections and reconnect mismatched ones using credentials from the same application. Existing unique valid connections continue working; this update does not repair stored connections or rotate credentials. Review prior misrouted messages separately. Startup, environment variables, configuration format and database schema are unchanged.

See the [migration and compatibility record](../../.ai/specs/2026-06-19-discord-communication-channel-integration.md#migration--backward-compatibility--credential-ownership-and-routing-9018). Deprecation steps 1–3 were waived by `@pkarw` under the Emergency Security Exception.
