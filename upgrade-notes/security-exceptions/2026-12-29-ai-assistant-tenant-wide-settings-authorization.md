---
pr: 14760
surface: "AI assistant settings, allowlist, and agent loop/prompt/mutation-policy mutation authorization and organization-selection error behavior (STABLE API routes)"
classification: STABLE
spec: .ai/specs/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md
---

## AI assistant tenant-wide settings authorization (2026-12-29)

Previously, `ai_assistant.settings.manage` granted for a subset of organizations permitted configuration mutations with tenant-wide consequences. Retaining those successful writes in a deprecation bridge would preserve the privilege escalation for restricted administrators. The change removes that authorization path without a bypass flag and preserves unrelated route contracts.

`PUT`/`DELETE /api/ai_assistant/settings`, `PUT`/`DELETE /api/ai_assistant/settings/allowlist`, `PUT`/`DELETE /api/ai_assistant/ai/agents/[agentId]/loop-override`, `POST /api/ai_assistant/ai/agents/[agentId]/prompt-override`, and `POST`/`DELETE /api/ai_assistant/ai/agents/[agentId]/mutation-policy` require unrestricted all-organization management authority. Settings and allowlists also reject API-key mutations. Organization-selection errors preserve their `403`/`422` status and headers instead of becoming `500`.

Clients must handle the denials and use a supported administrator flow. Operators must delegate configuration writes to an intentionally unrestricted administrator and review existing values; no database conversion is needed. See the [upgrade note](../unreleased/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md) and [specification](../../.ai/specs/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md#migration--backward-compatibility).

**Sign-off pending:** a human core-team maintainer must acknowledge the Emergency Security Exception and waiver of deprecation steps 1–3 in their own comment or review on PR #14760 before merge. No waiver is asserted by this record or by automation.
