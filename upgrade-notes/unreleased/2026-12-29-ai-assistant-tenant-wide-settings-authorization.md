---
pr: 14760
spec: .ai/specs/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md
---

## AI assistant settings require all-organization authority (#14760)

No database migration.

Organization-restricted administrators with `ai_assistant.settings.manage` now receive `403` when mutating AI settings, model/provider allowlists, or agent loop, prompt, and mutation-policy overrides. API keys can no longer mutate settings or allowlists. Administrators with unrestricted all-organization authority retain supported writes. Invalid organization selections return their original `403` or `422` error, preserving cookie-clearance headers, rather than `500`.

Client authors: handle `403` as insufficient authority and `422` by selecting an authorized organization; do not retry writes using another organization to bypass the denial. Move API-key-based configuration writes to a supported authenticated administrator flow. URLs, methods, payload schemas, and successful response fields are preserved.

Operators: use an administrator intentionally granted `ai_assistant.settings.manage` for all organizations. Keep restricted organization administrators restricted and delegate these configuration changes to the authorized operator. Existing rows need no conversion, but review settings previously written by restricted actors. Downgrading restores the vulnerable authorization behavior.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-29 under the [Emergency Security Exception](../security-exceptions/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md) ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14760#issuecomment-8187797576)).
