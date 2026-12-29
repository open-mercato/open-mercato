# Execution Plan: Document OCR Providers

- **Slug**: `document-ocr-providers`
- **Branch**: `feat/document-ocr-providers`
- **Source doc**: `.ai/specs/2026-12-07-document-ocr-providers.md` (PR #11894)
- **Additional spec**: `.ai/specs/2026-12-08-additional-document-ocr-providers.md` (PR #11962)
- **Mode**: Spec-implementation run (`om-auto-create-pr-loop`)
- **Validation runner**: local (`yarn` inside isolated worktree)

## Tasks

PR: #11963

| Phase | Step | Title | Exec | Status | Commit |
| --- | --- | --- | --- | --- | --- |
| 1 | 1.1 | Characterize existing OCR call sites and agent consumers | inline | done | 3115fcbb8a |
| 1 | 1.2 | Add shared OCR provider contract, runtime, conformance suite, and bootstrap loader | inline | done | committed |
| 1 | 1.3 | Add CLI ocr-providers generator and watch integration | inline | done | committed |
| 2 | 2.1 | Create @open-mercato/ocr-provider-openai default package (100% BC) | inline | done | committed |
| 2 | 2.2 | Create @open-mercato/ocr-provider-tesseract on-host package | inline | done | committed |
| 3 | 3.1 | Create @open-mercato/ocr-provider-ollama multi-driver package (default Qwen) | inline | done | committed |
| 3 | 3.2 | Create @open-mercato/ocr-provider-openrouter package | inline | done | committed |
| 3 | 3.3 | Create @open-mercato/ocr-provider-azure package (Vision Read, Document Intelligence, OpenAI Vision) | inline | done | committed |
| 3 | 3.4 | Create @open-mercato/ocr-provider-google package (Cloud Vision, Gemini Vision) | inline | done | committed |
| 3 | 3.5 | Create @open-mercato/ocr-provider-claude package (Messages API + hardened CLI) | inline | done | committed |
| 3 | 3.6 | Create @open-mercato/ocr-provider-antigravity and @open-mercato/ocr-provider-codex packages | inline | done | committed |
| 4 | 4.1 | Wire attachments host facade, upload/worker stale-job guard, structure OCR provenance, and agent orchestrator | inline | done | committed |
| 4 | 4.2 | Add partition processing disclosure leaf, server snapshot, i18n, and UI/integration tests | inline | done | committed |
| 4 | 4.3 | Wire app/template registries, template-sync transform, package.json, docs, and Delta archive | inline | done | committed |
| 5 | 5.1 | Live-verify Ollama Qwen, Tesseract, env API keys, and CLIs; run full gate, review, and finalize | inline | done | committed |

## Goal

Implement pluggable server-only document OCR providers across Open Mercato per `#11894` and `#11962`: extract the default OpenAI driver into `@open-mercato/ocr-provider-openai` enabled by default for 100% BC, ship `@open-mercato/ocr-provider-tesseract` and seven additional provider packages (`ollama`, `openrouter`, `azure`, `google`, `claude`, `antigravity`, `codex`), wire attachment + document-structure + enterprise agent consumers with strict eligibility/stale-job/SSRF/subprocess guards, expose the read-only partition processing disclosure in the attachments settings dialog, and verify live against local Ollama Qwen, Tesseract, configured env API keys, and local CLIs.

## Non-goals

- Database schema changes or migrations (zero new tables/columns).
- Changing attachment storage drivers, upload/partition/structure HTTP route shapes, or queue payload schemas.
- Tenant-editable provider credentials or UI provider selectors (operator-only via `OM_DOCUMENT_OCR_PROVIDER` and `src/providers/ocr.ts`).
- Committing `.env` secrets or live cloud keys into tests, comments, or logs.

## Risks

- Backward compatibility: Unset `OM_DOCUMENT_OCR_PROVIDER` must preserve exact legacy `OcrService` / `OPENAI_API_KEY` / `OCR_MODEL` / `OCR_DEFAULT_PROMPT` behavior.
- Template sync: `apps/mercato/src/providers/ocr.ts` registers all 9 packages lazily while `packages/create-app/template/src/providers/ocr.ts` stays minimal (`openai` only) via `scripts/template-sync.ts` transform.
- Security: HTTP providers use `@open-mercato/shared/lib/url-safety` + redirect rejection; CLI providers enforce explicit env allowlists, `shell: false`, `--` arg separation, tool lockdown, and `0o700` temp cleanup.
