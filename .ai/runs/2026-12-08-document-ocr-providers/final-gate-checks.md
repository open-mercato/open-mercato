# Final Gate Checks — Document OCR Providers

- **Runner**: local (`yarn` in isolated worktree)
- **PR**: #11963 (`feat/document-ocr-providers` → `main`)
- **Specs**: `.ai/specs/2026-12-07-document-ocr-providers.md` (#11894), `.ai/specs/2026-12-08-additional-document-ocr-providers.md` (#11962)

## Automated Gate Results

| Check | Result |
| --- | --- |
| `yarn build:packages` (83 packages) | PASS |
| `yarn generate` | PASS (`ocr-providers.generated.ts` emitted cleanly) |
| `yarn i18n:check-sync` & `yarn i18n:check-usage` | PASS (all 5 locales in sync) |
| `yarn template:sync` | PASS (`providers/ocr.ts` transform verified) |
| `yarn typecheck` (81 packages) | PASS |
| All 9 `@open-mercato/ocr-provider-*` conformance + unit tests | PASS (9/9 suites) |
| `@open-mercato/shared` OCR contract & bootstrap tests | PASS (2/2 suites, 9 tests) |
| `@open-mercato/cli` generator, watch & quiet entrypoint tests | PASS (5/5 suites, 82 tests) |
| `@open-mercato/core` `attachments` module tests (incl. `ocrHost`, `AttachmentOcrDisclosure`) | PASS |
| `@open-mercato/enterprise` `agent_orchestrator` OCR & stager tests | PASS |
| `scripts/__tests__/dockerfile-runtime-copy.test.mjs` | PASS (9/9 tests) |
| `yarn test:repo-wide-guards` | PASS (58/58 test files) |
| `eslint.ds.config.mjs` (`AttachmentOcrDisclosure.tsx`, `AttachmentPartitionSettings.tsx`) | PASS (0 errors) |
| `yarn build:app` (Next.js 16.4.5 production build) | PASS |
| Browser bundle isolation (`.next/static/` grep for `ocr-provider-`) | PASS (zero client leakage) |

## Independent Code Review Pass

- Adversarially reviewed full diff against `BACKWARD_COMPATIBILITY.md`, security boundaries, DS rules, and template sync.
- All 8 findings (1 High: `globalThis[Symbol.for(...)]` shared registry/cache + cold-start coalescing; 4 Medium: non-fatal CLI bootstrap on invalid env, `findOneWithDecryption` tenant/org scoping in `ocrQueue.ts`, `image/jpg` & MIME parameter normalization, Ollama 0-models and Azure/Google 404 probe checks; 3 Low: `response.body?.cancel()`, pre-extract agent provenance id & sanitized filename extension, provider-agnostic log & bounded Codex output file read) were fixed and re-verified against the full gate.

## Live Local Verification (Synthetic Invoice PNG, 2/2 tokens matched, zero secrets logged)

| Provider | Mode / Driver | Probe | Result | Duration |
| --- | --- | --- | --- | --- |
| `open-mercato/tesseract` | local binary (`eng`) | ok | PASS (2/2) | 177 ms |
| `open-mercato/ollama` | `ollama-chat` (`qwen4:latest`, `think: false`) | ok | PASS (2/2) | 10,038 ms (cold load) |
| `open-mercato/ollama` | `openai-compatible` (`qwen4:latest`) | ok | PASS (2/2) | 2,236 ms |
| `open-mercato/ollama` | `ollama-generate` (`qwen4:latest`, `think: false`) | ok | PASS (2/2) | 501 ms |
| `open-mercato/openrouter` | Chat Completions (`OPENROUTER_API_KEY` from `.env`) | ok | PASS (2/2) | 3,729 ms |
| `open-mercato/claude` | `cli` (`claude-haiku-4-5`) | ok | PASS (2/2) | 5,301 ms |
| `open-mercato/codex` | `codex exec -i` (`reasoningEffort: low`) | ok | PASS (2/2) | 6,115 ms |
| `open-mercato/antigravity` | `agy --print=` (`effort: low`) | ok | PASS (2/2) | 9,959 ms |
| `open-mercato/openai`, `azure`, `google`, `claude (api)` | HTTP APIs | stub-verified | Offline conformance PASS (API keys empty in local `.env`) | — |

## UI Verification Note

- Static DS lint (`eslint.ds.config.mjs`), SSR render tests (`AttachmentOcrDisclosure.test.tsx`), and Next.js production build + bundle-isolation verification passed. Live Playwright browser QA screenshots were not captured because no running app server / Playwright test-env descriptor was active; PR is labeled `needs-qa` for human UI verification of `/backend/config/attachments`.
