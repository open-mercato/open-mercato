# Additional Document OCR Providers

Status: ready
Extends: .ai/specs/2026-12-07-document-ocr-providers.md

## 📝 TLDR

Operators need first-party document OCR providers beyond OpenAI and Tesseract so they can run open-source local vision models (Ollama with configurable drivers defaulting to Qwen), route through multi-model aggregators (OpenRouter), use enterprise cloud OCR APIs (Microsoft Azure OCR, Google OCR, Anthropic Claude), or delegate to locally authenticated coding-agent CLIs (Antigravity `agy`, OpenAI `codex`). This specification extends the v1 page-recognition contract in `.ai/specs/2026-12-07-document-ocr-providers.md` with seven additive npm packages while keeping `@open-mercato/ocr-provider-openai` as the separate default package enabled out of the box for 100% backward compatibility.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Q1. Should all seven providers be specified in one extension spec and implemented alongside `#11894` in a single PR? | Yes — operator-directed scope: one cohesive extension spec covering the seven provider packages on the identical v1 `@open-mercato/shared/lib/ocr/provider` contract, shipped in one implementation PR with `.ai/specs/2026-12-07-document-ocr-providers.md`. | Explicit operator instruction for this delivery; every package shares the exact v1 page-recognition contract and conformance suite with zero schema, route, or UI changes beyond `#11894`. |
| Q2. How should Ollama expose configurable drivers and default model? | Support three selectable transport drivers (`ollama-chat`, `ollama-generate`, `openai-compatible`) via `OLLAMA_OCR_DRIVER` (default `ollama-chat`), defaulting to `qwen4:latest` (`OLLAMA_OCR_MODEL` → `OLLAMA_MODEL` → `qwen4:latest`) with `OLLAMA_OCR_THINK=false` by default for fast OCR on reasoning-capable Qwen models. | Covers native Ollama multimodal endpoints and OpenAI-compatible Ollama gateways behind one package while keeping local Qwen vision OCR working out of the box. |
| Q3. Should non-OpenAI providers accept the legacy partition `ocrModel` field (`gpt-4o` / `gpt-4o-mini`)? | No — set `acceptsPartitionModelOverride: false` on all seven additional providers. | `AttachmentPartitionSettings.tsx` restricts the legacy partition model dropdown to OpenAI models (`gpt-4o`, `gpt-4o-mini`), and existing partitions store `'gpt-4o'`. Ignoring legacy `ocrModel` prevents passing `'gpt-4o'` to Ollama/Claude/Gemini/Azure/Codex/Antigravity while preserving stored partition values on unrelated saves per `.ai/specs/2026-12-07-document-ocr-providers.md`. |
| Q4. Which APIs should Microsoft Azure OCR and Google OCR target? | Support explicit mode selection with deterministic env auto-detection: Azure (`vision-read`, `document-intelligence`, `openai-vision`) and Google (`cloud-vision`, `gemini-vision`). | Operators may hold either dedicated OCR service credentials (Azure AI Vision / Document Intelligence, Google Cloud Vision) or existing Azure OpenAI / Gemini Vision API keys. |
| Q5. How should Claude, Antigravity, and Codex authenticate and execute? | Claude defaults to Anthropic Messages API (`CLAUDE_OCR_MODE=api`) with optional headless `claude` CLI (`CLAUDE_OCR_MODE=cli`); Antigravity (`agy`) and Codex (`codex`) execute strictly via bounded, shell-free subprocesses using explicit env allowlists and `0o700` private temp directories. | Keeps API providers pure HTTP and enforces defense-in-depth (no inherited server secrets, no `--dangerously-skip-permissions`, tool lockdown, `--` argument separation) for CLI providers operating on untrusted document images. |
| Q6. Are the additional providers installed or enabled by default in standalone scaffolds? | No — only `@open-mercato/ocr-provider-openai` is registered by default in `packages/create-app/template/src/providers/ocr.ts` (and `package.json.template`), while `apps/mercato/src/providers/ocr.ts` lazily registers all nine workspace packages with a `scripts/template-sync.ts` transform keeping the starter template minimal. | Preserves 100% backward compatibility, lean standalone installs, and zero idle runtime or egress overhead until an operator explicitly sets `OM_DOCUMENT_OCR_PROVIDER`. |

## Overview

This specification covers seven first-party npm packages built on the server-only page-recognition provider contract (`@open-mercato/shared/lib/ocr/provider`, `contractVersion: 1`) introduced by `.ai/specs/2026-12-07-document-ocr-providers.md`:

- **Local / Open-Source VLM**: `@open-mercato/ocr-provider-ollama` (`open-mercato/ollama`)
- **Multi-Model Cloud Aggregator**: `@open-mercato/ocr-provider-openrouter` (`open-mercato/openrouter`)
- **Enterprise Cloud OCR & Vision**: `@open-mercato/ocr-provider-azure` (`open-mercato/azure`), `@open-mercato/ocr-provider-google` (`open-mercato/google`), `@open-mercato/ocr-provider-claude` (`open-mercato/claude`)
- **Headless Agent CLI Drivers**: `@open-mercato/ocr-provider-antigravity` (`open-mercato/antigravity`), `@open-mercato/ocr-provider-codex` (`open-mercato/codex`)

Storage, attachment authorization, partition opt-in, PDF rasterization, resource caps, and partition UI disclosure remain owned by Mercato as specified in `.ai/specs/2026-12-07-document-ocr-providers.md`.

## 📝 Problem Statement

- `.ai/specs/2026-12-07-document-ocr-providers.md` introduces pluggable page recognition but only specifies `@open-mercato/ocr-provider-openai` (default) and `@open-mercato/ocr-provider-tesseract`.
- Deployments running local open-weight vision-language models (e.g., Qwen on Ollama) need a first-party, configurable-driver adapter that runs on-host without cloud egress.
- Organizations standardized on OpenRouter, Microsoft Azure (AI Vision Read, Document Intelligence, or Azure OpenAI Vision), Google (Cloud Vision or Gemini Vision), Anthropic Claude, or locally authenticated coding-agent CLIs (Antigravity `agy`, OpenAI `codex`) need maintained, conformance-tested packages that obey Mercato's SSRF, subprocess-isolation, timeout, abort, and sanitization boundaries.

## 📝 Proposed Solution

Publish seven independent npm workspace packages under `packages/ocr-provider-*`, each exporting `ocrProvider` via `defineOcrProvider(...)` from `@open-mercato/shared/lib/ocr/provider` and declaring `openMercato.ocrProvider` (`contractVersion: 1`, `edition: "oss"`) in `package.json`:

| Package | Provider ID | Processing location | Legacy partition `ocrModel` override | Transports / Drivers | Supported image MIME types |
| --- | --- | --- | --- | --- | --- |
| `@open-mercato/ocr-provider-ollama` | `open-mercato/ollama` | Dynamic: `on-host` (loopback URL) or `external` (remote URL) | No (`false`) | `ollama-chat` (default), `ollama-generate`, `openai-compatible` | `image/png`, `image/jpeg`, `image/webp` |
| `@open-mercato/ocr-provider-openrouter` | `open-mercato/openrouter` | `external` | No (`false`) | OpenRouter Chat Completions API | `image/png`, `image/jpeg`, `image/webp`, `image/gif` |
| `@open-mercato/ocr-provider-azure` | `open-mercato/azure` | `external` | No (`false`) | `vision-read`, `document-intelligence`, `openai-vision` | `image/png`, `image/jpeg`, `image/webp`, `image/bmp`, `image/tiff` (`openai-vision`: `png`, `jpeg`, `webp`, `gif`) |
| `@open-mercato/ocr-provider-google` | `open-mercato/google` | `external` | No (`false`) | `cloud-vision`, `gemini-vision` | `image/png`, `image/jpeg`, `image/webp`, `image/gif` (`cloud-vision` also `image/bmp`, `image/tiff`) |
| `@open-mercato/ocr-provider-claude` | `open-mercato/claude` | `external` | No (`false`) | `api` (Anthropic Messages, default), `cli` (`claude -p`) | `image/png`, `image/jpeg`, `image/webp`, `image/gif` |
| `@open-mercato/ocr-provider-antigravity` | `open-mercato/antigravity` | `external` | No (`false`) | Headless `agy -p` subprocess | `image/png`, `image/jpeg`, `image/webp`, `image/gif` |
| `@open-mercato/ocr-provider-codex` | `open-mercato/codex` | `external` | No (`false`) | Headless `codex exec -i` subprocess | `image/png`, `image/jpeg`, `image/webp`, `image/gif` |

### Dynamic `processingLocation` on the v1 contract

The v1 contract in `@open-mercato/shared/lib/ocr/provider` supports either a static `processingLocation: 'on-host' | 'external'` or a settings-derived `resolveProcessingLocation(settings) => 'on-host' | 'external'` callback so Ollama accurately reports `on-host` for loopback URLs (`127.0.0.1`, `localhost`, `::1`) and `external` for remote Ollama endpoints without exposing a separate package.

### Alternatives considered

- **Single monolithic multi-vendor package**: Rejected — violates Mercato's workspace rule (one external provider per `packages/<provider-package>/`) and couples unrelated vendor configs/deps.
- **Reusing the legacy `AttachmentPartition.ocrModel` dropdown for non-OpenAI providers**: Rejected — `AttachmentPartitionSettings.tsx` restricts that field to OpenAI model IDs (`gpt-4o`, `gpt-4o-mini`), and existing partitions store `'gpt-4o'`. Setting `acceptsPartitionModelOverride: false` keeps operator model configuration in server env vars and preserves stored partition values untouched on save.
- **Heavy vendor SDK dependencies for REST providers**: Rejected — bounded `safeOutboundFetch` calls avoid transitive bloat, enforce uniform `AbortSignal` / redirect-rejection / response-size caps, and test cleanly against local HTTP stubs.

## 📝 Delta

### Capability: document-ocr-providers

#### ADDED Requirement: Ollama local and remote multi-driver OCR

When `OM_DOCUMENT_OCR_PROVIDER=open-mercato/ollama` is selected, Mercato SHALL route page recognition through the configured Ollama transport driver (`ollama-chat`, `ollama-generate`, or `openai-compatible`), defaulting to `ollama-chat` and model `qwen4:latest` with thinking disabled unless enabled by configuration, and SHALL disclose `on-host` for loopback URLs and `external` for remote URLs.

##### Scenario: Local Qwen OCR via default Ollama chat driver

- WHEN `OM_DOCUMENT_OCR_PROVIDER=open-mercato/ollama` targets `http://127.0.0.1:11434` with default settings
- THEN the deployment snapshot reports `on-host` processing and `acceptsPartitionModelOverride: false`, `POST /api/chat` executes with `think: false` and the page image, extracted UTF-8 text is bounded by `maxOutputChars`, and OpenAI is never initialized.

##### Scenario: Switching Ollama driver and enabling thinking

- WHEN `OLLAMA_OCR_DRIVER=openai-compatible` or `OLLAMA_OCR_DRIVER=ollama-generate` is set (or `OLLAMA_OCR_THINK=true` on native drivers)
- THEN recognition dispatches to `/v1/chat/completions` or `/api/generate` respectively with the configured thinking flag.

##### Scenario: Remote Ollama endpoint reports external processing

- WHEN `OLLAMA_BASE_URL` points to a non-loopback HTTPS host
- THEN the deployment snapshot discloses `external` processing rather than `on-host`.

#### ADDED Requirement: OpenRouter OCR provider

When `OM_DOCUMENT_OCR_PROVIDER=open-mercato/openrouter` is selected, Mercato SHALL recognize page images via OpenRouter's Chat Completions API with sanitized error mapping and support readiness probing via the models endpoint without uploading document data.

##### Scenario: Successful OpenRouter recognition and probe

- WHEN `OM_DOCUMENT_OCR_PROVIDER=open-mercato/openrouter` and `OPENROUTER_API_KEY` is configured
- THEN `probe()` succeeds against `/models`, `recognizePage()` sends the base64 image data URL with configured attribution headers and returns bounded text, and HTTP 401/429/5xx failures throw sanitized `OcrProviderError` without leaking credentials or falling back to OpenAI.

#### ADDED Requirement: Microsoft Azure OCR provider

When `OM_DOCUMENT_OCR_PROVIDER=open-mercato/azure` is selected, Mercato SHALL dispatch page recognition strictly to the selected or auto-detected Azure mode (`vision-read`, `document-intelligence`, or `openai-vision`), validate same-origin async polling URLs, and reject 3xx redirects.

##### Scenario: Azure AI Vision Read and Document Intelligence modes

- WHEN `AZURE_OCR_MODE=vision-read` or `AZURE_OCR_MODE=document-intelligence` is configured with valid endpoint and key
- THEN `vision-read` extracts lines in reading order from `readResult.blocks`, `document-intelligence` polls only same-origin `Operation-Location` URLs within bounded retries and returns `analyzeResult.content`, and a cross-origin `Operation-Location` fails closed with a sanitized error.

##### Scenario: Azure OpenAI Vision mode

- WHEN `AZURE_OCR_MODE=openai-vision` (or auto-detected from `AZURE_OPENAI_BASE_URL` and `AZURE_OPENAI_API_KEY`)
- THEN recognition calls the configured Azure OpenAI chat completions endpoint using `api-key` auth and returns bounded text.

#### ADDED Requirement: Google OCR provider

When `OM_DOCUMENT_OCR_PROVIDER=open-mercato/google` is selected, Mercato SHALL dispatch page recognition strictly to `cloud-vision` (`DOCUMENT_TEXT_DETECTION`) or `gemini-vision` (`generateContent`), failing closed on invalid settings or unsupported MIME types.

##### Scenario: Google Cloud Vision and Gemini Vision recognition

- WHEN `GOOGLE_OCR_MODE=cloud-vision` or `GOOGLE_OCR_MODE=gemini-vision` is configured with its API key
- THEN `cloud-vision` extracts `fullTextAnnotation.text` from `/v1/images:annotate` and `gemini-vision` extracts joined text parts from `/v1beta/models/{model}:generateContent`, with readiness probing requiring no document input.

#### ADDED Requirement: Anthropic Claude OCR provider

When `OM_DOCUMENT_OCR_PROVIDER=open-mercato/claude` is selected, Mercato SHALL default to the Anthropic Messages API (`mode=api`) and optionally support headless Claude CLI execution (`mode=cli`), returning sanitized errors on failure and never falling back to OpenAI.

##### Scenario: Claude Messages API recognition

- WHEN `OM_DOCUMENT_OCR_PROVIDER=open-mercato/claude` and `ANTHROPIC_API_KEY` is configured
- THEN `recognizePage()` calls `/v1/messages` with the base64 image block, joins returned text blocks bounded by `maxOutputChars`, and `probe()` verifies credentials against `/v1/models`.

#### ADDED Requirement: Hardened headless CLI OCR providers (Claude CLI, Antigravity, Codex)

When a subprocess CLI provider (`open-mercato/antigravity`, `open-mercato/codex`, or `open-mercato/claude` in `cli` mode) executes, Mercato SHALL enforce the per-invocation filesystem boundary below, isolate the page image in a `0o700` per-invocation temp directory with an allowlisted filename, spawn the binary without a shell using an explicit environment allowlist (excluding Mercato server secrets), enforce abort/timeout termination, and delete the temp directory on every outcome.

##### Scenario: Happy-path headless CLI extraction

- WHEN `open-mercato/codex`, `open-mercato/antigravity`, or `open-mercato/claude` (`cli` mode) processes a valid PNG page
- THEN the provider invokes the configured binary with fixed `argv` and `--` argument separation, returns trimmed UTF-8 text bounded by `maxOutputChars`, and removes the temp directory before returning.

##### Scenario: Aborted, timed-out, or failing CLI invocation

- WHEN a CLI OCR invocation is aborted via `signal`, exceeds its deadline, or exits non-zero
- THEN the child process is terminated, the temp directory is removed, and a sanitized `OcrProviderError` (`aborted`, `timeout`, or `transient`) is thrown without exposing raw stderr or secrets.

##### Scenario: Filesystem isolation and unavailable isolation backend

- For each CLI provider, host/provider integration tests use a CLI fixture that can read the current image and write its result under the real isolation backend. The fixture and a descendant must be denied reads of an external sentinel, a synthetic service configuration file, a sibling invocation's image, and a symlink from the invocation directory to an external fixture. Set up readable synthetic files outside the boundary so the test measures the boundary itself. Verify their contents never reach OCR output or provider request data.
- With isolation unavailable or setup deliberately failed, test that the host reports the provider unavailable, recognition returns a sanitized error, launches no CLI, sends no image, and cleans up any partial staging.

## 📝 Architecture

### Package layout and manifest

```text
packages/ocr-provider-<name>/
  package.json          # openMercato.ocrProvider: { contractVersion: 1, id: "open-mercato/<name>", edition: "oss" }
  tsconfig.json
  build.mjs             # esbuild ESM output to dist/index.js
  watch.mjs
  jest.config.cjs
  src/index.ts          # exports `ocrProvider` via defineOcrProvider(...)
  src/__tests__/*.test.ts
```

### Shared HTTP and SSRF invariants

All HTTP providers (`ollama`, `openrouter`, `azure`, `google`, `claude` API mode) share a strict outbound transport policy:

1. **URL safety & SSRF protection**: Route outbound requests through `@open-mercato/shared/lib/url-safety` (`resolveSafeOutboundUrl` / `safeOutboundFetch`) for all external providers, rejecting embedded URL credentials, non-HTTPS URLs (except explicit test-stub loopback overrides when allowed in settings/tests), private/link-local/metadata IP ranges, and `3xx` redirects (`redirect: 'manual'` followed by explicit rejection of 300–399 status codes so API keys and image bytes are never forwarded on redirect).
2. **Ollama private-host opt-in**: `@open-mercato/ocr-provider-ollama` allows loopback (`127.0.0.1`, `localhost`, `::1`) over `http:` by default (`processingLocation: 'on-host'`). Non-loopback private/LAN hosts require explicit `OLLAMA_OCR_ALLOW_PRIVATE_HOSTS=true` (otherwise blocked by `resolveSafeOutboundUrl`).
3. **Response size bounds**: Stream/read response bodies with a hard byte ceiling (`DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024`, 2 MiB; overridable via `maxResponseBytes` setting up to 8 MiB) before JSON parsing. The OCR wrapper uses the shared `readBoundedResponse` byte reader and maps overflow to the existing transient provider error. The shared reader supports an abort signal for pending reads and truncation for callers that consume only a prefix. OCR uses strict rejection.
4. **URL normalization**: Normalize trailing slashes consistently:
   - `OPENROUTER_BASE_URL`: strip trailing `/`; default `https://openrouter.ai/api/v1`; append `/chat/completions` and `/models`.
   - `ANTHROPIC_BASE_URL`: strip trailing `/` and trailing `/v1`; default `https://api.anthropic.com`; append `/v1/messages` and `/v1/models`.
   - `OLLAMA_BASE_URL`: strip trailing `/` and trailing `/v1` or `/api`; default `http://127.0.0.1:11434`.
   - `AZURE_*` / `GOOGLE_*`: strip trailing `/`.
5. **Error sanitization**: Map HTTP 401/403 → `invalid_settings`, 400/413/415 → `unsupported_input` or `invalid_settings`, 408/504/abort-timeout → `timeout`, abort → `aborted`, 429/5xx/network → `transient`. Never include API keys, headers, or raw upstream response text in thrown error messages.

### Shared Subprocess CLI invariants

All CLI providers (`antigravity`, `codex`, `claude` `cli` mode) share strict subprocess hardening:

1. **Mandatory filesystem isolation**: Run each invocation and all descendants in an OS-enforced, deny-by-default filesystem boundary. Use an isolated worker filesystem or an equivalent enforced per-invocation read allowlist. Expose only the read-only CLI/runtime files, the current page image, private writable scratch/output and the selected provider's narrowly provisioned authentication material. Exclude Mercato configuration, host homes, unrelated mounts, sibling invocation directories and inherited file descriptors. Image and result paths must resolve within the invocation boundary, including through symlinks. CLI flags are defense in depth. `probe()` reports `unavailable` when isolation cannot be established. `recognizePage()` applies the same gate before exposing the image or launching the CLI and returns sanitized `unavailable` on failure, with no fallback.
2. **Explicit environment allowlist**: Build the environment from scratch. Set `PATH`, `HOME`, `TMPDIR` and any required CLI config directory to worker-local locations. Provision only the selected provider's credentials and endpoint configuration. Never load an existing service account profile or CLI session.
3. **No shell, fixed `argv`, `--` separator**: Spawn via `node:child_process` `spawn(binary, args, { shell: false, cwd: tmpDir, env: allowlistedEnv, stdio: ['ignore', 'pipe', 'pipe'] })`. Reject `binary` containing NUL/CR/LF. Validate any `model` / `effort` string against `^[a-zA-Z0-9._:/-]{1,128}$` (no leading `-`, whitespace, or control chars). Always place `--` before positional prompt arguments.
4. **Private temp directory & allowlisted filename**: Inside the boundary, create `mkdtemp(join(tmpdir(), 'om-ocr-'))` with mode `0o700`, write `page.<ext>` derived strictly from the validated `mediaType` (`png`, `jpg`, `webp`, `gif`), and delete recursively in `finally`.
5. **Tool & permission lockdown**:
   - `codex`: `codex exec -i <imagePath> --sandbox read-only --skip-git-repo-check -o <resultPath> [--model <model>] [-c model_reasoning_effort=<effort>] -- <prompt>` (Codex attaches the image directly in read-only sandbox with no shell writes).
   - `claude` (`cli` mode): `claude -p --bare --output-format text --tools Read --allowedTools Read --strict-mcp-config --no-session-persistence --add-dir <tmpDir> [--model <model>] -- <prompt>` (restricts tool surface strictly to `Read`, disables hooks/MCP/memory/session persistence).
   - `agy`: `agy -p --output-format text --disable-slash-commands --sandbox --add-dir <tmpDir> [--model <model>] [--effort <effort>] -- <prompt>` (NEVER passes `--dangerously-skip-permissions`).
   - Document in operator docs that CLI providers execute local agent binaries on untrusted document images and require this filesystem boundary on every deployment. Document how to provision worker-local credentials and diagnose an unavailable isolation backend.
6. **Bounded output & kill escalation**: Cap buffered stdout/stderr at `DEFAULT_MAX_SUBPROCESS_OUTPUT_BYTES = 1024 * 1024` (1 MiB) and truncate recognized text to `maxOutputChars`. On `signal` abort or timeout, send `SIGTERM` and escalate to `SIGKILL` after 2 seconds if still alive.

### Environment variable matrix

| Provider | Environment variables | Defaults |
| --- | --- | --- |
| `open-mercato/ollama` | `OLLAMA_BASE_URL`, `OLLAMA_API_KEY`, `OLLAMA_OCR_DRIVER` (`ollama-chat` \| `ollama-generate` \| `openai-compatible`), `OLLAMA_OCR_MODEL`, `OLLAMA_MODEL`, `OLLAMA_OCR_PROMPT`, `OLLAMA_OCR_THINK`, `OLLAMA_OCR_KEEP_ALIVE`, `OLLAMA_OCR_TIMEOUT_MS`, `OLLAMA_OCR_ALLOW_PRIVATE_HOSTS` | `http://127.0.0.1:11434`, `ollama-chat`, `qwen4:latest`, `think=false`, `allowPrivateHosts=false` |
| `open-mercato/openrouter` | `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, `OPENROUTER_OCR_MODEL`, `OPENROUTER_OCR_PROMPT`, `OPENROUTER_HTTP_REFERER`, `OPENROUTER_APP_TITLE`, `OPENROUTER_OCR_TIMEOUT_MS` | `https://openrouter.ai/api/v1`, `openai/gpt-4o-mini`, `Open Mercato` |
| `open-mercato/azure` | `AZURE_OCR_MODE` (`vision-read` \| `document-intelligence` \| `openai-vision`), `AZURE_OCR_ENDPOINT`, `AZURE_OCR_API_KEY`, `AZURE_OCR_API_VERSION`, `AZURE_OCR_LANGUAGE`, `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`, `AZURE_DOCUMENT_INTELLIGENCE_API_KEY`, `AZURE_DOCUMENT_INTELLIGENCE_API_VERSION`, `AZURE_DOCUMENT_INTELLIGENCE_POLL_INTERVAL_MS`, `AZURE_DOCUMENT_INTELLIGENCE_MAX_POLL_ATTEMPTS`, `AZURE_OPENAI_BASE_URL`, `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_OCR_DEPLOYMENT`, `AZURE_OPENAI_MODEL`, `AZURE_OPENAI_API_VERSION`, `AZURE_OCR_PROMPT`, `AZURE_OCR_TIMEOUT_MS` | Auto-detect mode (`vision-read` → `document-intelligence` → `openai-vision`); `pollIntervalMs=500`, `maxPollAttempts=60`, `Retry-After` clamped `[200ms, 5000ms]` |
| `open-mercato/google` | `GOOGLE_OCR_MODE` (`cloud-vision` \| `gemini-vision`), `GOOGLE_CLOUD_VISION_API_KEY`, `GOOGLE_OCR_API_KEY`, `GOOGLE_CLOUD_VISION_ENDPOINT`, `GOOGLE_OCR_LANGUAGE_HINTS`, `GOOGLE_GENERATIVE_AI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GEMINI_ENDPOINT`, `GOOGLE_OCR_MODEL`, `GOOGLE_OCR_PROMPT`, `GOOGLE_OCR_TIMEOUT_MS` | Auto-detect mode (`cloud-vision` if Vision key set, else `gemini-vision`); `gemini-2.5-flash` |
| `open-mercato/claude` | `CLAUDE_OCR_MODE` (`api` \| `cli`), `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_OCR_MODEL`, `CLAUDE_OCR_PROMPT`, `CLAUDE_OCR_MAX_TOKENS`, `CLAUDE_OCR_TIMEOUT_MS`, `OM_OCR_CLAUDE_BIN` | `api` (default when unset), `https://api.anthropic.com`, `claude-haiku-4-5`, `maxTokens=4096`, `claude` |
| `open-mercato/antigravity` | `OM_OCR_ANTIGRAVITY_BIN`, `OM_OCR_ANTIGRAVITY_MODEL`, `OM_OCR_ANTIGRAVITY_EFFORT`, `OM_OCR_ANTIGRAVITY_PROMPT`, `OM_OCR_ANTIGRAVITY_TIMEOUT_MS` | `agy` |
| `open-mercato/codex` | `OM_OCR_CODEX_BIN`, `OM_OCR_CODEX_MODEL`, `OM_OCR_CODEX_REASONING_EFFORT`, `OM_OCR_CODEX_PROMPT`, `OM_OCR_CODEX_TIMEOUT_MS` | `codex` |

### App registration & create-app template parity

- `apps/mercato/package.json` adds workspace dependencies on all nine `@open-mercato/ocr-provider-*` packages (`openai`, `tesseract`, `ollama`, `openrouter`, `azure`, `google`, `claude`, `antigravity`, `codex`), and `apps/mercato/src/providers/ocr.ts` registers all nine lazily via literal dynamic imports (`() => import(...)`), with `@open-mercato/ocr-provider-openai` registered first as the default.
- `packages/create-app/template/package.json.template` adds ONLY `@open-mercato/ocr-provider-openai` (keeping standalone scaffolds lean while providing 100% BC out of the box).
- `scripts/template-sync.ts` defines a content transform for `providers/ocr.ts` (and `.env.example` stays synced) so `packages/create-app/template/src/providers/ocr.ts` registers `@open-mercato/ocr-provider-openai` by default and includes commented install/registration snippets for the optional provider packages (matching `src/providers/cache.ts`), keeping `yarn template:sync` green.

## 📝 Data Model

No tables, columns, or migrations. Provenance in structured extraction `stats` uses the allowlisted `{ providerId, packageVersion, attemptedPages, succeededPages }` fields from `.ai/specs/2026-12-07-document-ocr-providers.md`.

## 📝 API Contracts

No new HTTP routes or payload changes. All seven providers plug into `OM_DOCUMENT_OCR_PROVIDER` and `src/providers/ocr.ts` from `.ai/specs/2026-12-07-document-ocr-providers.md`.

## 📝 UI/UX

No new UI screens or components beyond the read-only partition disclosure in `.ai/specs/2026-12-07-document-ocr-providers.md`. Each provider's `processingLocation` (static or settings-derived) and `acceptsPartitionModelOverride: false` automatically drive the existing disclosure badge and hide the OpenAI-only model picker while preserving any stored `ocrModel` in the database.

## 📝 Edge Cases & Failure Scenarios

| Situation | Outcome |
| --- | --- |
| Ollama Qwen model spends token budget on reasoning (`thinking`) | Native Ollama drivers pass `think: false` by default (`OLLAMA_OCR_THINK=true` opts back in), producing clean OCR output promptly. |
| Azure Document Intelligence returns cross-origin `Operation-Location` or 3xx redirect | Provider rejects cross-origin polling URLs and 3xx redirects with a sanitized `OcrProviderError`, blocking SSRF and header leakage. |
| Azure Document Intelligence polling exceeds `maxPollAttempts` or `signal` aborts | Polling stops immediately, honors `Retry-After` clamped to `[200ms, 5000ms]`, and throws `timeout` or `aborted`. |
| Cloud API returns 401/403/429/5xx or body > `maxResponseBytes` | Response stream aborts at the byte cap; status maps to sanitized `OcrProviderError` without echoing secrets or upstream body text. |
| CLI binary (`agy`, `codex`, `claude`) missing, hangs, or exits non-zero | `probe()` fails with `unavailable`; `recognizePage()` terminates the child (`SIGTERM` → `SIGKILL`), removes the `0o700` temp directory in `finally`, and throws sanitized `OcrProviderError`. |
| Unsupported MIME type (e.g., `image/tiff` on Claude/OpenRouter/Ollama) | Provider fails closed with `unsupported_input` without invoking upstream APIs or falling back to another provider. |
| Additional provider selected while `OPENAI_API_KEY` is also present | Selected provider executes exclusively; OpenAI is never initialized. |

## Migration & Backward Compatibility

- **100% Backward Compatible**: When `OM_DOCUMENT_OCR_PROVIDER` is unset, `@open-mercato/ocr-provider-openai` serves the exact legacy OpenAI behavior (`OPENAI_API_KEY`, `OCR_MODEL`, `OCR_DEFAULT_PROMPT`, partition `ocrModel` precedence).
- **Additive Only**: All seven additional packages, their registrations, and their environment variables are strictly additive and opt-in. Removing or switching `OM_DOCUMENT_OCR_PROVIDER` requires only updating env vars and restarting OCR-consuming processes (web, workers, CLI).
- **Standalone Template Compatibility**: `packages/create-app/template` ships with `@open-mercato/ocr-provider-openai` only; existing standalone apps need no mandatory dependency additions unless opting into an additional provider.
- **No Deprecations or Schema Changes**: Zero removed exports, zero changed routes, zero database migrations.
- **Bounded response reader (#7597)**: The shared import is additive. The OCR text helper retains its arguments, byte limit settings, text encoding and overflow error. Existing provider callers need no migration.

## 📝 Risks & Impact Review

| Severity | Failure and affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| High | An untrusted document image influences the CLI agent to read unrelated files. | Require OS-enforced per-invocation filesystem isolation, worker-local credentials, and negative read-isolation integration tests. Disable CLI execution if isolation setup fails. | OCR output can still contain model-generated commentary. Provider authentication material remains accessible to its trusted runtime. |
| High | SSRF or credential leakage via custom base URLs or Azure polling headers. | `@open-mercato/shared/lib/url-safety` (`resolveSafeOutboundUrl` / `safeOutboundFetch`), explicit `OLLAMA_OCR_ALLOW_PRIVATE_HOSTS` opt-in, same-origin polling validation, and 3xx redirect rejection. | Operator-configured public hosts receive page images by design. |
| Medium | VLM output formatting variance (markdown fences, commentary) across models. | Concise OCR prompt requesting extracted text only, trim + `maxOutputChars` cap, and live qualification against local Ollama Qwen and configured API keys. | Minor phrasing/layout differences vs OpenAI `gpt-4o`. |

## 📋 Phasing

1. **Phase 1 — Open-source Ollama & OpenRouter packages**: Implement `@open-mercato/ocr-provider-ollama` (all 3 drivers, Qwen default, dynamic `processingLocation`) and `@open-mercato/ocr-provider-openrouter`, pass shared conformance tests, and verify live against local Ollama Qwen and `OPENROUTER_API_KEY`.
2. **Phase 2 — Enterprise Cloud OCR packages (Azure, Google, Claude)**: Implement `@open-mercato/ocr-provider-azure`, `@open-mercato/ocr-provider-google`, and `@open-mercato/ocr-provider-claude`, pass shared conformance tests with HTTP/CLI stubs, and verify live against available env keys (`AZURE_OPENAI_*`, `GOOGLE_GENERATIVE_AI_API_KEY`, `ANTHROPIC_API_KEY`).
3. **Phase 3 — Agent CLI OCR packages (Antigravity, Codex), App Registration & Integration**: Implement `@open-mercato/ocr-provider-antigravity` and `@open-mercato/ocr-provider-codex`, wire lazy registrations in `apps/mercato/src/providers/ocr.ts` with `scripts/template-sync.ts` transform for `packages/create-app/template`, add host/UI selection integration coverage and run the real-boundary acceptance cases for all three CLI providers, then verify live against installed CLIs inside the boundary, and archive the Delta.

## 📋 Implementation Plan

Implemented alongside `.ai/specs/2026-12-07-document-ocr-providers.md` in a single implementation PR per operator direction:

1. **Implement `@open-mercato/ocr-provider-ollama`** — `ollama-chat`, `ollama-generate`, and `openai-compatible` drivers, default `qwen4:latest`, `think: false` default, loopback `on-host` / remote `external` location, `OLLAMA_OCR_ALLOW_PRIVATE_HOSTS` guard, offline HTTP-stub conformance + unit tests.
2. **Implement `@open-mercato/ocr-provider-openrouter`** — OpenRouter Chat Completions transport via safe outbound fetch, attribution headers, `/models` probe, offline HTTP-stub conformance + unit tests.
3. **Implement `@open-mercato/ocr-provider-azure`** — `vision-read`, `document-intelligence` (same-origin async poll + `Retry-After` clamp + redirect rejection), and `openai-vision` modes with deterministic auto-detection, offline HTTP-stub conformance + unit tests.
4. **Implement `@open-mercato/ocr-provider-google`** — `cloud-vision` (`DOCUMENT_TEXT_DETECTION`) and `gemini-vision` (`generateContent`) modes with auto-detection, offline HTTP-stub conformance + unit tests.
5. **Implement `@open-mercato/ocr-provider-claude`** — Anthropic Messages API (`api`, default) and hardened headless `claude` CLI (`cli`, env allowlist, `--tools Read`, `--strict-mcp-config`) modes, offline HTTP + fake-CLI conformance + unit tests.
6. **Implement `@open-mercato/ocr-provider-antigravity` and `@open-mercato/ocr-provider-codex`** — hardened shell-free subprocess adapters (`agy` without `--dangerously-skip-permissions`, `codex exec -i --sandbox read-only`), explicit env allowlists, `0o700` temp dirs, abort/kill cleanup, offline fake-CLI conformance + unit tests.
7. **Wire app registrations, template-sync transform, docs, integration tests, and live verification** — update `apps/mercato/package.json`, `apps/mercato/src/providers/ocr.ts`, `packages/create-app/template/package.json.template`, `scripts/template-sync.ts`, `.env.example`, and docs; extend host/UI integration tests for non-OpenAI `on-host`/`external` selection parity; run the filesystem isolation and unavailable-backend integration scenarios for all three CLI providers, then execute non-committed local smoke verification against live Ollama Qwen, Tesseract, configured env keys, and isolated local CLIs (reporting pass/fail with zero secret output).
8. **Archive the Delta** — record all implemented capability requirements and evidence into `.ai/specs/capabilities/document-ocr-providers.md` on the implementation PR.

## Final Compliance Report

| Area | Status | Design evidence |
| --- | --- | --- |
| Module ownership & decoupling | PASS | Seven isolated `packages/ocr-provider-*` workspace packages with zero ORM, storage, or cross-module coupling. |
| Backward compatibility (`BACKWARD_COMPATIBILITY.md`) | PASS | Strictly additive; `@open-mercato/ocr-provider-openai` remains the default when `OM_DOCUMENT_OCR_PROVIDER` is unset; `acceptsPartitionModelOverride: false` preserves stored `ocrModel` values. |
| Security & SSRF / Subprocess isolation | PASS (design) | URL safety, redirect rejection and same-origin Azure polling are explicit. CLI launch is gated on an enforced per-invocation filesystem boundary. Implementation acceptance requires real boundary tests for denied reads and fail-closed setup. |
| Encryption & sensitive data | PASS | No new DB columns; server secrets are excluded from the worker environment and filesystem. Only provider-scoped authentication material is provisioned in the worker and redacted from errors and logs. |
| Design System & UI (`AttachmentPartitionSettings`) | PASS | Reuses the read-only DS disclosure from `2026-12-07-document-ocr-providers.md`; zero new client code or bundles. |
| Standalone template sync (`create-app`) | PASS | `scripts/template-sync.ts` transform keeps `packages/create-app/template/src/providers/ocr.ts` minimal (`openai` default + commented optional providers). |
| Test coverage & Delta archive | PASS | Offline conformance + unit tests per package, host/UI integration coverage, live local smoke qualification, and Step 8 Delta archival. |

## Changelog

- 2026-12-13 — Reported bounded-response cancellation cleanup failures without changing overflow, truncation or abort results.

- 2026-12-12 — Implemented the #7597 shared bounded response reader and migrated the OCR text wrapper while preserving its existing transient overflow error.

- 2026-12-08 — Added extension specification for seven additional document OCR provider packages (Ollama, OpenRouter, Microsoft Azure OCR, Google OCR, Claude, Antigravity, Codex) and incorporated architectural review hardening (partition model override guard, SSRF/redirect protection, CLI env allowlist & tool lockdown, template-sync transform, complete env/MIME matrices, and Delta archive step).

- 2026-12-08 — Made per-invocation CLI filesystem isolation mandatory and added fail-closed and denied-read acceptance scenarios.
