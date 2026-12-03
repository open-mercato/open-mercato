# Execution Plan: Structured Catalog Module Installation

- **Source doc:** `.ai/specs/2026-11-05-structured-catalog-module-installation.md`
- **Spec PR:** #8775 (merged)
- **Branch:** `feat/structured-catalog-module-installation`
- **Date:** 2026-12-01

## Goal

Implement the consumer-side capabilities defined in `.ai/specs/2026-11-05-structured-catalog-module-installation.md` in `packages/create-app`: a searchable interactive terminal module picker with numbered-prompt fallback, validated typed installation recipes (`installationByLine`) behind an exact legacy-command parity gate, locally rendered disabled-core enable advice, and comprehensive unit + PTY CLI parity tests.

## Scope

- **In scope (`packages/create-app`):**
  - Searchable interactive terminal prompt (`src/lib/catalog/searchable-picker.ts`) over the exact same eligible rows, identity keys, warnings, indentation, and resolver/printer pipeline as the existing numbered prompt, plus automatic fallback for non-capable terminals (`TERM=dumb`, missing `setRawMode`, raw-mode failure).
  - Additive optional `installationByLine` field on schema-v1 `CatalogModule`, validated typed step reader (all 5 step kinds: `module-add`, `module-enable`, `package-add`, `env-flag`, `generate`), exact rendered parity gate against the validated legacy command, and publisher-facing parity diagnostic helper (`checkCatalogRecipeParity`).
  - Locally rendered disabled-core advice in `catalog-step.ts` (`reportSelection` and `requirementHint`) using `@open-mercato/core` and the shared module-ID validator/renderer, emitting a diagnostic without a command on invalid core IDs.
  - Unit tests, live-fixture round-trip parity tests, CLI installer arg-parity tests, and PTY-driven end-to-end tests in `packages/create-app/src/lib/catalog/`.
- **Non-goals:**
  - No automatic package installation or command execution (scaffolding stays manual and plan-only).
  - No changes to `picker.json` endpoint URLs, saved `.mercato/catalog-selection.json` schema v1, preset optional capability reporting, or CLI installer flags.
  - No new npm dependencies in `packages/create-app`.
  - External catalog publisher (`modules.openmercato.com`) dual-publication rollout remains a separate follow-up in the publisher repository once ownership/deployment is confirmed.

## Implementation Plan

### Phase 1: Prompt presentation

- **1.1** Create `packages/create-app/src/lib/catalog/searchable-picker.ts` with pure state/filtering/formatting helpers, keyboard navigation (Up/Down, Space toggle vs search-input Space, Esc/Ctrl+U clear, Backspace, Enter confirm, Ctrl+C cancel), viewport scrolling/wrap accounting, and terminal capability detection (`canUseSearchablePicker`).
- **1.2** Wire the searchable prompt into `packages/create-app/src/lib/catalog/catalog-step.ts` and `packages/create-app/src/index.ts` (`maybeRunCatalogStep`) while keeping the numbered prompt fallback and preserving all existing non-interactive, `--modules`, `--no-module-picker`, preset, and imported-app paths.
- **1.3** Add unit tests for the searchable picker and extend `packages/create-app/src/lib/catalog/catalog-cli.test.ts` with PTY-driven tests against a local loopback fixture server covering filtering, spaces in query, empty matches, clearing search, persistent multi-select across queries, hidden transitive requirements, shared-ID package disambiguation, empty confirm, Ctrl+C cancel, `TERM=dumb` numbered fallback, and output/plan/indentation parity.

### Phase 2: Structured recipes and disabled-core advice

- **2.1** Add optional `installationByLine` to `CatalogModule` in `packages/create-app/src/lib/catalog/types.ts` and implement validated typed recipe parsing, entry-level checks, exact legacy-command parity gate (`resolveLineInstallation` / `installCommandFor`), and publisher-facing parity validation (`checkCatalogRecipeParity`) in `packages/create-app/src/lib/catalog/fetch-catalog.ts`.
- **2.2** Update disabled-core advice in `packages/create-app/src/lib/catalog/catalog-step.ts` (`reportSelection` and `requirementHint`) to render commands locally via `@open-mercato/core` and the shared module-ID validator, emitting a diagnostic without a command when the core module ID is invalid.
- **2.3** Add contract fixtures and tests in `packages/create-app/src/lib/catalog/catalog.test.ts` covering all 5 step kinds, compound and multi-package recipes, bounded limits, unknown keys/kinds, legacy-only/parity-matched/invalid/mismatched recipes, present-invalid legacy lines, full `picker-live-2026-11-05.json` parity, disabled-core advice (including tampered `core.install` and invalid IDs), and CLI `parseModuleInstallArgs` parity.

### Phase 3: Spec update, validation, and review

- **3.1** Update `.ai/specs/2026-11-05-structured-catalog-module-installation.md` status/changelog to record consumer implementation and verify preset inventory and `packages/create-app` full test suite.
- **3.2** Run the full configured validation gate (`validation.commands`) and execute the `om-auto-review-pr --autofix` review pass.

## Risks

- **ANSI redraw / wrapping in narrow or varied PTYs:** Track wrapped line heights from `stdout.columns` and window visible rows against `stdout.rows`; verify in a real PTY harness.
- **Backward compatibility of `CatalogStepOptions` and `CatalogModule`:** Keep all new fields optional so existing callers and tests stay compatible.
- **Recipe security boundary:** Never let a structured recipe make an ineligible entry eligible or override a rejected legacy command; strictly allowlist step kinds, keys, and bounded lengths.

## Progress

PR: #11438

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prompt presentation

- [x] 1.1 Implement searchable terminal picker module — 7c762ae08a
- [x] 1.2 Wire searchable prompt and numbered fallback into catalog step and CLI — 7c762ae08a
- [x] 1.3 Add unit and PTY CLI parity tests for searchable and numbered prompts — 7c762ae08a

### Phase 2: Structured recipes and disabled-core advice

- [x] 2.1 Add typed installationByLine reader, exact parity gate, and publisher parity checker — 2c6ac251a1
- [x] 2.2 Render disabled-core advice locally with shared module-ID validation — 2c6ac251a1
- [x] 2.3 Add structured recipe, disabled-core, live-catalog, and CLI arg-parity tests — 2c6ac251a1

### Phase 3: Spec update, validation, and review

- [x] 3.1 Update spec status and verify full create-app test suite — 7d2c50635d
- [x] 3.2 Run full validation gate and automated code review — da461102e0
