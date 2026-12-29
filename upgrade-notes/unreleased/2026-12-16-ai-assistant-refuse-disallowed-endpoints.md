---
pr: 12784
spec: .ai/specs/implemented/2026-04-27-ai-agents-provider-model-baseurl-overrides.md
---

## Saved AI endpoints fail closed when no longer allowed (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #10982, closes #7616).**

Chat (`POST /api/ai/chat`) and structured-object (`POST /api/ai/run-object`) calls now stop with HTTP `400` and `code: 'baseurl_not_allowlisted'` when their selected saved endpoint is no longer allowed. Previously they silently sent prompt input to the provider default.

- **Clients:** handle the typed `baseurl_not_allowlisted` `400` error and retry only after the configuration is corrected or an explicitly permitted endpoint is selected.
- **Operators:** restore the approved origin to `AI_RUNTIME_BASEURL_ALLOWLIST`, replace the saved endpoint, or clear the override to explicitly select the provider default. The settings response adds optional `baseURLBlocked` alongside a `null` effective `baseURL` for blocked entries. Stored settings and credentials do not require migration.
- **Compatibility:** silent fallback to the provider default would preserve unintended prompt disclosure. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception.
