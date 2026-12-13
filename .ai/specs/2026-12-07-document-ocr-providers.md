# Document OCR providers

Extends: .ai/specs/2026-10-21-document-structure-extraction.md

Related: .ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md

## 📝 TLDR

Operators need to choose where scanned pages are processed. Attachment text extraction and the document-structure OCR fallback are both tied to the OpenAI implementation. This proposal introduces app-owned npm provider registration, preserves the existing OpenAI path for deployments without an explicit selection, and qualifies an on-host Tesseract option. Storage, opt-ins, text parsing, and access policy stay with Mercato.

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| Q1. Who selects the provider? | The deployment selects one page recognizer. An explicit `off` disables provider calls. | Operators control credentials, runtime resources, and whether images leave the deployment. Existing partition policy still controls eligibility. |
| Q2. Which paths share the recognizer? | Both attachment OCR pipelines and the default first-party agent adapters that already delegate to attachment OCR. | App-level routing needs to cover those current call sites. Enterprise-specific extraction interfaces and deliberate app overrides remain valid. |
| Q3. What proves the contract? | Package OpenAI first, then qualify Tesseract on Linux with preinstalled executable and language data. | This exercises two implementations while preserving the original deployment path. An opted-in local installation should run without egress. |
| Q4. Where should administrators see the selection? | Use a read-only disclosure next to the existing OCR toggle in the attachment partition dialog. | The operator owns provider configuration. The partition administrator needs to understand document egress and whether the existing model field applies. |

## Overview

The scope is page recognition for attachment images and scanned PDF pages. It covers the host's default path into the existing agent document-ingest and OCR sidecar adapters. Rich document intelligence, new document parsers, document-rendering services, and tenant-editable provider credentials are outside this capability. Search continues to consume attachment extraction products through its current policies.

## Problem Statement

- Attachment HTTP upload and the scoped service independently instantiate `OcrService` to decide whether to enqueue OCR. A separate worker constructs it again to process jobs. Those paths use `OPENAI_API_KEY` availability as a proxy for OCR availability. [HTTP upload](../../packages/core/src/modules/attachments/api/route.ts) · [Scoped upload](../../packages/core/src/modules/attachments/lib/scoped-upload-service.ts) · [Queue processing](../../packages/core/src/modules/attachments/lib/ocrQueue.ts)
- The document-structure registry can add extraction engines, but its existing scanned-PDF and image paths still lazily construct `OcrService`. Replacing a whole engine would require duplicating PDF page selection, text-layer handling, and block reconstruction to change only the recognizer. [OCR structure engine](../../packages/core/src/modules/attachments/lib/documentStructure/engines/ocr.ts)
- The default agent ingest wrapper and the OCR sidecar path can independently construct the OpenAI-backed service. Leaving either path on an implicit OpenAI fallback would give operators an inaccurate view of their deployment's egress. [Agent ingest wrapper](../../packages/enterprise/src/modules/agent_orchestrator/lib/context/documentOcrProvider.ts) · [Agent attachment staging](../../packages/enterprise/src/modules/agent_orchestrator/lib/runtime/attachmentStager.ts)
- The partition dialog labels its model field as an LLM model. A local recognizer takes an operator-configured language pack and has no use for that field. [Partition dialog](../../packages/core/src/modules/attachments/components/AttachmentPartitionSettings.tsx)

## Prior spec drift

The original document structure spec describes the partition settings form as `CrudForm`. The shipped page uses `AttachmentPartitionSettings`, an existing client `DataTable` and `Dialog` that load through the partitions endpoint. Extend that dialog without replacing its CRUD flow. The prior spec's structure engine registry describes a wider parsing seam, so both registry customization and the existing OpenAI-backed default should be characterized before adding page recognition providers. [Prior UI design](2026-10-21-document-structure-extraction.md#uiux) · [Current settings page](../../packages/core/src/modules/attachments/backend/config/attachments/page.tsx) · [Current engine registry](../../packages/core/src/modules/attachments/lib/documentStructure/engines/registry.ts)

## Proposed Solution

Follow the [infrastructure provider registration model](../../apps/docs/docs/architecture/infrastructure-providers.mdx) with one entry point for page recognition. Publish `@open-mercato/ocr-provider-openai` with the current page recognition behavior. Qualify `@open-mercato/ocr-provider-tesseract` as the second implementation with its runtime dependencies supplied by the deployment. The existing attachment-facing service continues to compose file parsing, recognizer calls, and output formatting.

Tesseract documents a command-line boundary, UTF-8 text output, and separate language data. These are sufficient for Mercato's current text and page-anchor products. Characterize fidelity with a representative printed corpus. Exclude geometry and recognition confidence from v1. [Tesseract installation](https://github.com/tesseract-ocr/tessdoc/blob/main/Installation.md) · [Tesseract command-line usage](https://github.com/tesseract-ocr/tessdoc/blob/main/Command-Line-Usage.md)

A whole-file OCR adapter could consume raw PDFs and return text, but would create a second place for untrusted PDF handling, page selection, and resource limits. OCRmyPDF's own guidance treats isolation of untrusted PDFs as a distinct concern. Reuse Mercato's bounded preparation and give providers images only. [OCRmyPDF PDF security](https://github.com/ocrmypdf/OCRmyPDF/blob/main/docs/pdfsecurity.md)

## 📝 Delta

### Capability: document-ocr-providers

#### ADDED Requirement: Explicit deployment selection

Mercato SHALL use the same explicitly registered page recognizer for its default OCR paths in every participating process. Selecting `off` or an unavailable provider SHALL prevent calls to a different recognizer.

##### Scenario: Local extraction with a cloud key present

- WHEN the web process and workers select Tesseract and a legacy OpenAI key is present
- THEN eligible attachment pages are processed on-host and the OpenAI client is never initialized for OCR.

##### Scenario: Missing binary or language data

- WHEN the deployment explicitly selects Tesseract and its installation is unavailable
- THEN the readiness check reports the configuration error and eligible OCR attempts never fall through to OpenAI.

#### ADDED Requirement: Eligibility gate for an explicitly selected OCR provider

For an explicitly selected provider, the attachment OCR worker SHALL resolve the current scoped attachment and partition before provider use and skip an OCR job after its attachment has moved or the applicable OCR policy was revoked.

##### Scenario: Partition policy changes while the job is waiting

- WHEN an explicit OCR provider is selected, a job was queued for an attachment, and an administrator turns OCR off before the worker starts
- THEN the worker skips recognition and leaves the existing extracted text intact.


#### ADDED Requirement: Read-only processing disclosure

The partition dialog SHALL show the deployment's configured OCR processing location while its OCR toggle is on and show a model field only when the selected route uses the legacy model option.

##### Scenario: Saving a partition on a local deployment

- WHEN a local provider is selected and a partition already contains an OpenAI model value
- THEN the dialog identifies on-host processing, does not render an editable OpenAI model field, and preserves the stored model when the administrator saves another setting.

## Architecture

**Configuration and lifecycle.** `src/providers/ocr.ts` in the monorepo app and standalone template exports `ocrProviders`, an array of typed registrations. Each has a namespaced ID, contract version, literal lazy import, and server settings callback. `yarn generate` records the optional registry along the existing cache/queue/KMS pattern. The process runtime resolves it after environment loading and before OCR use in the web server, OCR workers, and OCR-aware CLI. It owns the lifetime of the selected recognizer and closes it on shutdown. Settings and deployment credentials stay server-side. Browser code cannot import the registry. An environment selector can only select a known registration.

| `OM_DOCUMENT_OCR_PROVIDER` | Effective configuration |
| --- | --- |
| Unset | Existing OpenAI adapter, `OPENAI_API_KEY`, `OCR_MODEL`, `OCR_DEFAULT_PROMPT`, option precedence, and missing-key behavior. Existing apps and standalone templates continue to work. |
| `off` | Skip all deployment-managed recognizer calls. Keep eligible built-in native text extraction and stored outputs. |
| Registered provider ID | Use only that package and validated settings. Report unknown IDs, contract mismatch, or invalid configuration before processing any page. Treat unavailable executable, missing language data, or connection failure as explicit provider unavailability. |

Set the same selector and configuration on every OCR-consuming process. Document a coordinated restart and queue drain on cutover. A queued job keeps its existing payload and resolves the effective provider when it executes. An operator who needs jobs to finish under the old provider must drain before switching. There are no per-job secrets, provider selectors, or retries to a different provider.

**Provider contract.** Publish a small server-only `@open-mercato/shared/lib/ocr/provider` entry point with `defineOcrProvider`, typed registration, and conformance fixtures. A provider declares supported image MIME types, `on-host` or `external` processing, and whether it accepts the existing partition model override. It validates settings, optionally probes availability without document input, and implements `recognizePage({ image, mediaType, signal, maxOutputChars, modelOverride? }) → { text }` and cleanup when it owns persistent resources. The adapter receives no storage path, URL, filename, attachment ID, tenant or organization ID, access principal, queue, or DB handle. Settings, label and processing declarations come from explicitly trusted packages. The processor schema validates output and generates sanitized errors that differentiate invalid configuration, unsupported input, timeout, and transient provider failure.

**Shared host pipeline.** Resolve one page recognizer through the attachment host facade. Both upload entry points use the same host eligibility check and retain their queue-or-native-text decisions. The legacy worker and inline queue fallback share the host facade. The structure registry's default image engine and its worker's PDF fallback receive the same provider resolution through dependency injection. Custom `DocumentStructureEngine` registrations and explicit test overrides keep their contract. Existing host page preparation, PDF text-layer preference, and `auto`/`never`/`force` rules run before image recognition. For structured PDF extraction, `ocr: 'force'` selects every processed page, including pages with readable native text, subject to existing page caps and partition gating. A populated PDF text layer on the existing legacy path does not require OCR. Preserve the parser selection for DOCX, text, spreadsheets, and other supported formats.

**Authorization and limits.** Use the actual tenant and organization on the attachment, authorized storage references, current partition flags, and existing owner-access rules. The legacy system worker gets authority only from its existing authorized enqueue path and preserves its current eligibility rules when the provider selector is unset. Before any explicitly selected provider can run, the legacy worker rechecks the exact attachment, partition and storage identity before materializing bytes and again before committing output. A changed identity causes a safe skip. Structure jobs keep their existing actor, scope, and partition checks. Check file size, image type and decoded dimensions, page limits, process and worker concurrency, deadlines and output bounds at the host boundary. Preserve the existing OpenAI page timeout/token controls and add a finite validated character ceiling for new explicit adapters. Forward a bounded abort signal, wait for or terminate canceled work, and discard results delivered after cancellation. Clean up temporary material on every outcome. Provider response text is untrusted content.

**OpenAI adapter.** Preserve the shipped prompt, `ocrModel → OCR_MODEL → gpt-4o` precedence where currently used, trim semantics, image input mapping, no page SDK retries, and timeout/token behavior. Keep the compatibility `OcrService` export and explicit constructor options for direct callers of the legacy service. Migrate built-in call sites to the deployment-managed facade. Legacy external code that directly constructs its own adapter remains an explicit integration outside that deployment-managed routing.

**Local adapter.** Treat Tesseract as an operator-installed executable with preprovisioned, allowlisted languages and runtime-qualified image formats. An adapter may normalize through the existing bounded image path where supported. Unsupported input fails locally without forwarding. Run under a bounded low-privilege worker with network egress disabled, using controlled input/output streams or a per-invocation private temporary directory. Invoke the executable without a shell or arguments derived from attachment filenames or tenants. Bound stdout/stderr, runtime, CPU and memory. Kill work after deadline and remove artifacts. `ocrModel` stays stored and is ignored by Tesseract. Use existing worker concurrency settings with a documented smaller deployment budget when local recognition is resource-bound.

**Agent compatibility.** The default agent document-ingest adapter and staging sidecar use the deployment-managed attachment processing facade for their existing authorized inputs. Retain the agent-specific `DocumentOcrProvider` interface, intentional custom overrides, source/page mapping, confidence semantics, and legacy `ocr_openai_vision` identity when OpenAI executes. Emit a distinct provenance ID for a different recognizer. No implicit env-backed OpenAI route may run after an explicit selection when the managed facade is missing or fails. Keep existing plain-text sidecar reuse and the agent's optional-ingest failure behavior. This switch applies to default page OCR, so other model calls or custom agent integrations have their own data-processing configuration.

## Data Models

No tables, columns, or migration. Keep legacy `Attachment.content` serialization, including the existing page markers for multi-page PDFs. Keep structured extraction IDs, hashes, engine version, output status, page locators, failure fields, encryption maps, and section lifecycle. Record a bounded provider ID, package version, and counts of attempted/succeeded pages in existing scoped extraction `stats` when provider calls occurred. Never record prompts, paths, credentials, raw errors, recognized text, or unvalidated provider metadata there. Existing readers tolerate missing provenance. Existing reusable results remain valid across provider switches. On the current structured extraction endpoint, an authorized `force: true` request bypasses extraction-cache reuse. The separate `ocr: 'force'` setting controls PDF page selection. A failed rerun retains the prior good structured result and its search representation through the existing path.

## API Contracts

- Keep `POST /api/attachments`, `/api/attachments/partitions` methods and shapes, the scoped `attachmentService` interface, queue names and payloads, and `GET/POST /api/attachments/structure/:id` and `GET /api/attachments/structure/:id/sections` contracts. Existing upload responses keep their accepted semantics independently of downstream OCR results. A backend readiness probe for OCR-consuming roles and an operator dependency check return bounded status codes only, without uploading a document.
- Keep `requiresOcr`, `ocrModel`, `extractDocumentStructure`, and `indexDocumentSections` meaning and authorization. A model value stored before a local cutover stays untouched on unrelated edits. The provider choice is never accepted through partition mutations, query strings, or UI state.
- Preserve the existing disabled or unconfigured legacy outcome. For explicitly selected but unavailable OCR, structured extraction keeps usable text and marks attempted-but-unreadable pages as partial under the existing contract. An OCR-dependent attempt with no usable content stores a failed status with a sanitized localized mapping, preserving prior good output. This distinguishes explicit provider failures from the existing intentional OCR-disabled skip.

## UI/UX

Settings → Storage → Attachment partitions → Edit or create partition. When `Require OCR/text extraction` is checked, the existing dialog shows one disclosure below it. On-host identifies execution location and hides the model picker. External identifies that eligible page images may be sent outside the deployment. The stock external path keeps its existing model picker. Disabled/unavailable uses the existing warning treatment and explains why OCR will not run without blocking save. The snapshot reports selection and known configuration only, so it does not imply live worker reachability. Existing section indexing warnings remain separate from page processing. Toggle-off hides the disclosure and model controls while preserving draft settings. Use i18n, `Alert`, existing switch and `Select`, keyboard focus order, `Escape`, and `Cmd/Ctrl+Enter`. On small screens the dialog content scrolls independently.

Pending design proposal, [interactive partition dialog](assets/document-ocr-providers/mockup-01-partition-ocr.html). Use `?provider=external`, `?provider=unavailable`, or `?provider=off` to preview alternate deployment states. The mockup uses synthetic partition data.

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/document-ocr-providers/current-01-partition-ocr.png) · [Proposed default state](assets/document-ocr-providers/mockup-01-partition-ocr.png) · [Proposed unavailable state](assets/document-ocr-providers/mockup-02-unavailable.png)

### Frontend Architecture Contract

| Route / surface | Server root and data owner | Client island | Guardrail |
| --- | --- | --- | --- |
| `/backend/config/attachments` | Existing `page.tsx` reads a small sanitized deployment selection snapshot and passes it with existing props. Authorization uses the existing page guard. | Existing `AttachmentPartitionSettings.tsx` owns form state and renders an extracted presentational disclosure through DS primitives. | No new client roots, dependencies, global client providers, network calls, or expansion of the existing large form beyond the disclosure wiring. Keep provider registries and their dependencies in server bootstrap. |

The touched client file already hosts the table and stateful dialogs. Keep new display logic in a small leaf imported by that client island. Before implementation merges, capture a route-load and dialog hydration smoke, keyboard toggling and submission checks, `yarn check:client-boundaries`, and a production route/bundle comparison proving provider SDKs stay server-only. Target zero new heavy browser dependencies or page-root client directives.

## Edge Cases & Failure Scenarios

| Situation | Outcome |
| --- | --- |
| Worker starts after a partition change or attachment removal | Skip recognition on revoked eligibility or changed source identity. Clean up temporary resources and leave the attachment's previous OCR result intact. |
| Native PDF text plus scanned pages | Reuse the text layer and recognize only host-selected image pages. Preserve original page numbers and unreadable/capped-page reporting. |
| Runtime failure mid-document | Keep eligible pages and partial status where meaningful. Map total explicit-provider failure to sanitized failure. Avoid cross-provider retry or replacing previous good results with a failed forced run. Existing queue retry and bounded per-page timeout policies remain in force. |
| Disabled provider or unsupported file | Avoid recognizer initialization. Continue the existing native-text path where applicable. Unsupported MIME never causes a remote fallback. |
| Slow, oversized, malformed or canceled input/output | Apply input and output limits, cancel work within the host deadline, and discard late results. Release worker capacity and clean up temp artifacts. |
| Duplicate or stale execution | Serial recognition per job remains bounded. Preserve the existing structure deduplication and transaction checks. Late flat writes are fenced against source identity changes. |

## Migration & Backward Compatibility

- Unset selection always uses the existing environment model and missing-key behavior. Preserve the current import paths, `OcrService` runtime signatures, public method shapes, and engine and queue IDs. Characterize scoped upload, request upload, queue worker, plain-text fallback, PDF markers, structured OCR statuses, and existing agent compatibility before replacing transport wiring.
- Package OpenAI with its default app registration and keep the legacy compatibility loader for older app bootstraps and callers. Prove packed install and startup from a generated standalone app. Do not remove the old contract or require a lockstep application template upgrade.
- For a provider change, deploy packages and assets to all consuming roles, confirm readiness, and cut over together. Roll back by selecting the previous registration or unsetting the selector, then restarting the same roles. Never configure a remote rollback when operator policy prohibits egress. Previously stored text, locators, and provenance stay available. Reprocess selected documents only when quality or policy requires new results.

## Risks & Impact Review

| Severity | Failure and affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| High | Inconsistent web, worker, or agent selections can send sensitive page bytes to the wrong service. | Explicit selection, no alternate recognizer, coordinated rollout, runtime readiness by role, test both default AO paths, and no-egress local qualification. | Custom agent adapters and operator-supplied packages can intentionally process data elsewhere. |
| High | Local native processing can monopolize worker resources or mishandle untrusted images. | Existing bounded host renderer, finite data limits and deadlines, constrained execution, fixed argv, and shutdown/failure injection tests. | OCR quality and processing time vary with document complexity, scripts, and image quality. |
| Medium | Local recognition may produce weaker ordering or wording than a vision model. | Evaluate screen text and mapped pages on a synthetic corpus. Keep native text, old output, and deliberate reruns. Never fabricate confidence or geometry. | A text-only result cannot give document-intelligence accuracy guarantees. |
| Medium | Stored output can reflect a recognizer used before cutover. | Keep provenance on new structured runs and document that retry/rollback affects future runs. | Legacy and historical outputs can have unknown provenance. |

## Phasing

1. Extract the page boundary and qualify OpenAI compatibility behind the existing default. Explicit selection and `off` ship with verified bootstrap parity.
2. Qualify the on-host transport and add the operator disclosure used for both providers. Ship only after packed and real local runtime verification.

## Implementation Plan

1. **Characterize current call sites.** Extend `lib/__tests__/ocrService.test.ts`, `lib/__tests__/ocrQueue.test.ts`, `__tests__/ocr-worker.test.ts`, `lib/documentStructure/__tests__/engines/ocr.test.ts`, upload tests and agent document ingest/stager tests. Pin legacy OpenAI signatures, blank/capped/scanned and native PDF pages, missing-key and queue-overflow behavior, actor/partition gates, and existing page-marker output. Characterize `ocr: 'force'` with both readable and unreadable PDF pages and verify that it selects every processed page within existing caps when partition OCR is enabled. Verify that disabling partition OCR still prevents recognition. Freeze the unset path on the unchanged branch. In the explicit-provider phase, verify that revocation or a stale storage reference results in no invocation and leaves prior output intact. Complete this test step on the unchanged route surface.
2. **Add the registration and first package.** Add a shared server contract and pack fixture, named app/standalone registry, selected runtime with health and shutdown, and extracted OpenAI transport. Wire both upload paths, flat worker and inline fallback, structure image/PDF fallback, and first-party agent default consumers. Keep opt-ins and stable classes/DI names. Test all consuming entry points with a stub recognizer. The stale-job guard ships with the first explicit selection. Before Phase 1 exposes explicit selection, cover the actual attachment upload and structure routes and the existing default agent ingest/stager integration with a deterministic fake. Verify no invocation after revoked OCR, a changed storage reference, explicit off, or failed selection.
3. **Qualify Tesseract.** Run the same packed conformance suite using pinned Linux executable and language assets, with egress disabled. Use printed synthetic PNG/JPEG and hybrid, scanned and text-only PDFs with known page IDs, plus timeout, no-text, oversized image, cancel, saturation and installed-language failure fixtures. Verify the supported media matrix, temp cleanup, no-network failure behavior, provider metadata, and repeatable output quality floors for the test corpus.
4. **Expose the configured processing location.** Add the scoped settings page snapshot and disclosure under the existing toggle using DS components. Localize the disclosures and failures. Reuse the existing model field when applicable. Verify that an unrelated update on a local deployment leaves `ocrModel` intact and that the browser bundle contains neither provider implementation.
5. **Extend integration coverage for the local provider and settings.** Extend attachment integration fixtures under `packages/core/src/modules/attachments/__integration__/` and the existing enterprise agent suites under the agent module. Create scoped rows via APIs, use synthetic files, and delete records in teardown. Exercise `POST /api/attachments`, one real `attachmentService`-backed owner upload, `POST/GET /api/attachments/structure/:id` and sections with pagination/content, both active and turned-off partitions, scope/owner denial, and the settings dialog plus its partition API writes. Verify disabled and unavailable behavior on two distinct tenant/org scopes and a failed forced extraction retaining prior good indexed output. Starter and package tests use a deterministic fixture adapter or local offline engine and require no live cloud key.
6. **Archive the Delta** into `.ai/specs/capabilities/document-ocr-providers.md` with source and implemented evidence, on the implementation PR.

## Final Compliance Report

| Area | Design evidence |
| --- | --- |
| Module ownership and scope | Shared page contract has no storage/ORM authority. Attachment and agent hosts check their existing identity and partition policies. No direct new ORM relationship or provider reads. |
| Compatibility | Additive registration and launcher wiring, preserved starter fallback, schema, queue payloads and APIs. Explicit opt-in with documented rollback. |
| Sensitive data | Existing encryption maps and egress opt-ins apply. Diagnostics and provenance are allowlisted. Includes off and local negative egress tests. |
| UI | Existing authorized server root, settings dialog, translation and DS primitives. Proposed prototype is separate from application code. |
| Test coverage | Baseline characterization, hosted role wiring, standalone packing, real local processing, scope and UI coverage are specified. This specification makes no runtime implementation claim. |

## Changelog

- 2026-12-07 — Proposed deployment-managed document OCR provider packages and a partition processing disclosure.
