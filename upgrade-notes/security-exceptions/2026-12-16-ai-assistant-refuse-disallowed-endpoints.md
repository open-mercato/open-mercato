---
pr: 12784
surface: "AI Assistant chat and structured-object runtime endpoint resolution (`POST /api/ai/chat`, `POST /api/ai/run-object`, STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/2026-04-27-ai-agents-provider-model-baseurl-overrides.md
---

## AI Assistant refuse disallowed saved endpoints (2026-12-16, #12784)

STABLE §7: `POST /api/ai/chat` and `POST /api/ai/run-object` now fail closed with HTTP `400` (`code: 'baseurl_not_allowlisted'`) when a selected saved endpoint is no longer permitted by `AI_RUNTIME_BASEURL_ALLOWLIST` or URL safety rules, rather than silently falling back to the provider's default public endpoint. Retaining silent fallback as a deprecation bridge would continue leaking prompts and tenant data to an unintended third-party provider.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #10982, closes #7616). See the [upgrade notes](../unreleased/2026-12-16-ai-assistant-refuse-disallowed-endpoints.md) and [specification](../../.ai/specs/implemented/2026-04-27-ai-agents-provider-model-baseurl-overrides.md).
