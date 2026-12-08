# Capability: document-ocr-providers

Deployment operators can select a server-only npm page-recognition provider (or `off`) for attachment OCR, document-structure OCR fallback, and default first-party agent OCR consumers via `src/providers/ocr.ts` and `OM_DOCUMENT_OCR_PROVIDER`, while preserving `@open-mercato/ocr-provider-openai` by default for 100% backward compatibility.

## Requirement: Explicit deployment selection

Mercato SHALL use the same explicitly registered page recognizer for its default OCR paths in every participating process (`web`, `workers`, `cli`). Selecting `off` or an unavailable provider SHALL prevent calls to a different recognizer.

### Scenario: Local extraction with a cloud key present

- WHEN the web process and workers select `open-mercato/tesseract` or local `open-mercato/ollama` and `OPENAI_API_KEY` is present
- THEN eligible attachment pages are processed on-host and the OpenAI provider is never initialized for OCR.

### Scenario: Missing binary, language data, or unregistered provider

- WHEN the deployment explicitly selects a provider whose runtime/settings are unavailable
- THEN readiness checks report a sanitized configuration error and OCR attempts never fall through to OpenAI.

Source: .ai/specs/2026-12-07-document-ocr-providers.md

## Requirement: Eligibility gate for an explicitly selected OCR provider

For attachment OCR jobs, the worker SHALL resolve the current scoped attachment and partition before provider use and again before persisting content, skipping OCR if the attachment moved or partition OCR policy was revoked.

### Scenario: Partition policy changes while the job is waiting

- WHEN a job was queued for an attachment and an administrator disables `requiresOcr` or replaces the attachment before the worker runs
- THEN the worker skips recognition and preserves prior extracted text intact.

Source: .ai/specs/2026-12-07-document-ocr-providers.md

## Requirement: Read-only processing disclosure

The attachment partition dialog SHALL display the deployment's configured OCR processing location (`on-host`, `external`, `disabled`, or `unavailable`) when `requiresOcr` is enabled, and SHALL render the legacy OpenAI `ocrModel` selector only when the selected provider accepts partition model overrides.

### Scenario: Saving a partition on a local or non-OpenAI deployment

- WHEN an on-host or non-OpenAI provider is selected and a partition already holds a stored `ocrModel`
- THEN the dialog displays the deployment disclosure, hides the OpenAI model picker, and preserves the stored `ocrModel` value on save.

Source: .ai/specs/2026-12-07-document-ocr-providers.md

## Requirement: Multi-driver Ollama, cloud API, and hardened CLI OCR providers (Enterprise-licensed)

First-party npm packages SHALL implement the v1 `@open-mercato/shared/lib/ocr/provider` contract across `@open-mercato/ocr-provider-openai` (the sole OSS MIT default, `edition: "oss"`) and eight commercial Enterprise packages named under `packages/enterprise-*` (`edition: "enterprise"`, `private: true`, `license: "SEE LICENSE IN LICENSE.md"`, gated at runtime by `OM_ENABLE_ENTERPRISE_MODULES=true`): `@open-mercato/enterprise-ocr-provider-tesseract`, `@open-mercato/enterprise-ocr-provider-ollama` (`ollama-chat`, `ollama-generate`, `openai-compatible`; default `qwen4:latest`, `think: false`, dynamic `on-host`/`external`), `@open-mercato/enterprise-ocr-provider-openrouter`, `@open-mercato/enterprise-ocr-provider-azure` (`vision-read`, `document-intelligence`, `openai-vision`), `@open-mercato/enterprise-ocr-provider-google` (`cloud-vision`, `gemini-vision`), `@open-mercato/enterprise-ocr-provider-claude` (`api` & hardened `cli`), `@open-mercato/enterprise-ocr-provider-antigravity` (`agy` CLI), and `@open-mercato/enterprise-ocr-provider-codex` (`codex` CLI), enforcing SSRF/redirect rejection for HTTP transports and explicit env allowlists, shell-free execution, `--` argument separation, tool lockdown, and `0o700` temp directory cleanup for CLI transports.

### Scenario: Enterprise activation gate blocks commercial providers when Enterprise is off

- WHEN `OM_ENABLE_ENTERPRISE_MODULES` is unset or `false` and `OM_DOCUMENT_OCR_PROVIDER` selects any Enterprise OCR provider (e.g. `open-mercato/ollama` or `open-mercato/tesseract`)
- THEN the host rejects selection before calling `load()` or `settings()` with `OcrProviderError('edition_unavailable')`, never falls back to OpenAI, and the partition settings UI discloses that an Enterprise license and `OM_ENABLE_ENTERPRISE_MODULES=true` are required.

### Scenario: Conformance and isolation across all first-party OCR packages

- WHEN each package executes the shared `@open-mercato/shared/lib/ocr/conformance` suite
- THEN manifest metadata, settings validation, readiness probe, unsupported-MIME rejection, abort handling, bounded text output, and idempotent cleanup all pass without live cloud dependencies.

Source: .ai/specs/2026-12-08-additional-document-ocr-providers.md

### Scenario: Uploaded images cannot expose neighboring files to an agent CLI

- WHEN Claude CLI, Codex CLI, or Antigravity CLI runs an OCR probe or processes an image
- THEN Linux Bubblewrap provides a fresh filesystem namespace with isolated home, configuration, and temp directories. A recognition run mounts the input image read-only and, for Codex, one output file. The application filesystem and ambient credential stores are not mounted.
- AND when Bubblewrap cannot enforce the namespace, the probe and recognition fail closed.
- AND offline conformance verifies the CLI can read its image while an adjacent synthetic private file and the original image path are inaccessible.

### Scenario: Partition configuration discloses the configured deployment selection

Run `TC-ATT-033` in an isolated test deployment with `DEMO_MODE=false` and `SELF_SERVICE_ONBOARDING_ENABLED=false`. Repeat with `OM_DOCUMENT_OCR_PROVIDER` unset, `open-mercato/tesseract`, `off`, and `qa/missing-ocr-provider`. The browser test verifies the disclosure and model selector, saves the partition, and checks the setting after reopening. The authorization test exercises the settings page and partition endpoint with a scoped user who lacks `attachments.manage`.
