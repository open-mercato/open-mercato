---
pr: 15149
---

## Built-in OpenAI default model is `gpt-5.4-mini` (#15149)

OpenAI has deprecated `gpt-5-mini` and rejects calls to it. The default used when `OM_AI_MODEL` is not set is now `gpt-5.4-mini` in the OpenAI provider, the full-app Docker Compose files and `mercato deploy railway`. The model picker lists it instead of `gpt-5-mini`. Azure is unchanged, because its ids are your own deployment names.

**Action:**

- Replace `gpt-5-mini` wherever you pinned it: `OM_AI_MODEL`, `OM_AI_<MODULE>_MODEL`, agent `defaultModel` values and tenant or agent overrides in AI settings.
- If you limit models with `OM_AI_AVAILABLE_MODELS_OPENAI` or a tenant allowlist, add `gpt-5.4-mini`.
- Scaffolded apps keep their own Compose files. Update the `OM_AI_MODEL` fallback there.
