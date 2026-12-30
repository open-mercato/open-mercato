---
pr: 14896
spec: .ai/specs/2026-10-21-chat-run-tracing-and-citations.md
---

## Provider-agnostic `reasoningEffort` and `modelSettings` parity (#14896)

No database migration is required.

- **Shared call contract (`@open-mercato/ai-assistant`):** `AiAgentCallSettings`, `aiAgentCallSettingsSchema`, and `aiAgentHttpCallSettingsSchema` (including workflow `INVOKE_AGENT` `callSettings`, UI-defined agent definitions, `AGENT.md` frontmatter, and Eval APIs) now accept optional `reasoningEffort` (`'none' | 'low' | 'medium' | 'high'`). Raw `providerOptions` remains strictly rejected over HTTP, UI, `AGENT.md`, workflow, and Eval boundaries.
- **Provider translation, capability fallbacks, and precedence:** `toSdkCallSettings` / `resolveReasoningEffortProviderOptions` translate `reasoningEffort` into Vercel AI SDK provider options constrained to the selected model's supported tiers:
  - OpenAI / Azure: `{ openai: { reasoningEffort } }`; original `gpt-5`, `gpt-5-mini`, and `gpt-5-nano` model IDs (including dated snapshots) clamp unsupported `'none'` to `'minimal'`. Newer models and custom Azure deployment names retain the requested tier, and explicit caller provider options still win.
  - Anthropic: `'none'` → `{ thinking: { type: 'disabled' } }`; adaptive Claude 4.6+ models → `{ thinking: { type: 'adaptive' }, effort }`; budget-based Claude models → `{ thinking: { type: 'enabled', budgetTokens } }` (`low: 1024`, `medium: 4096`, `high: 16384`, preserving caller `maxOutputTokens`).
  - Google Gemini: Gemini 3+ Flash/Flash-Lite/unspecified → `thinkingLevel` (`'none' → 'minimal'`, `'low'`, `'medium'`, `'high'`); Gemini 3.1+ Pro (e.g. `gemini-3.1-pro-preview`) clamps unsupported `'none'` up to `'low'`; Gemini 3.0 Pro clamps `'none' → 'low'` and maps `'medium' → 'high'`; Gemini 2.5 Pro clamps `'none'` up to its minimum nonzero `thinkingBudget` (`128`); Gemini 2.5 Flash/Flash-Lite maps `0`/`1024`/`4096`/`16384`; pre-2.5 models (`gemini-1.*`, `gemini-2.0-*`) and unknown/local providers (e.g. Ollama, Groq, OpenRouter) gracefully no-op without throwing.
  - Precedence is `callSettings` > `GOVERNANCE.json` `modelSettings` > `AGENT.md` / definition `modelSettings` > provider default, merged key by key. Explicit caller `providerOptions` always take precedence over `reasoningEffort`-derived provider options.
- **File-defined agents (`AGENT.md`):** `AGENT.md` frontmatter now supports an optional `modelSettings` block mapping or inline JSON/YAML flow object (validated against `aiAgentHttpCallSettingsSchema` during both `yarn generate` and runtime loading, with quote-aware comment handling for stop sequences containing `#`). When both `AGENT.md` and `GOVERNANCE.json` declare `modelSettings`, `GOVERNANCE.json` overrides key by key.
- **Eval CLI parity (`@open-mercato/enterprise`):** `mercato agent_orchestrator eval` now accepts `--max-output-tokens <int>` and `--reasoning-effort <none|low|medium|high>`.
