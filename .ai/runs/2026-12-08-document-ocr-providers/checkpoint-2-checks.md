# Checkpoint 2 Checks (Steps 3.1–3.6)

- **Runner**: local (`yarn`)
- **Completed**: All seven additional OCR provider packages from Spec #11962:
  - `3.1` `@open-mercato/ocr-provider-ollama` (`ollama-chat`, `ollama-generate`, `openai-compatible`; default `qwen4:latest`, `think: false`, dynamic `on-host`/`external`)
  - `3.2` `@open-mercato/ocr-provider-openrouter`
  - `3.3` `@open-mercato/ocr-provider-azure` (`vision-read`, `document-intelligence` with same-origin polling guard, `openai-vision`)
  - `3.4` `@open-mercato/ocr-provider-google` (`cloud-vision`, `gemini-vision`)
  - `3.5` `@open-mercato/ocr-provider-claude` (`api` + hardened `cli`)
  - `3.6` `@open-mercato/ocr-provider-antigravity` & `@open-mercato/ocr-provider-codex` (hardened shell-free subprocesses)
- **Targeted validation**: `build`, `test` (shared conformance + unit tests), and `typecheck` passed for all 7 packages.
- **UI pass**: Skipped (no UI files touched yet; lands in Phase 4 Step 4.2).
