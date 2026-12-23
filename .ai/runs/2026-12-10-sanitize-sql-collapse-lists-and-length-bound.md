# Execution Plan: Collapse ARRAY/VALUES Lists and Bound Statement Length in `sanitizeSqlStatement`

Source doc: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md
Spec PR: #12184
Issue: #12178
Engine: om-auto-create-pr (steps: 5, --loop: no)

## Goal

Extend `sanitizeSqlStatement()` in `@open-mercato/telemetry` to collapse `ARRAY[...]` and multi-row `VALUES (...), (...)` literal lists behind `collapseLists` (retaining `collapseInLists` as a deprecated alias), bound scanning to `maxScanBytes` UTF-8 bytes at token boundaries with ` /* truncated */` without triggering fail-closed redaction, enable `{ collapseLists: true, maxScanBytes: 65536 }` in `PG_INSTRUMENTATION_OPTIONS.requestHook`, and archive the Delta capability spec.

## Scope

- `packages/telemetry/src/provider/sanitize-sql.ts`
- `packages/telemetry/src/provider/otlp-provider.ts`
- `packages/telemetry/src/__tests__/sanitize-sql.test.ts`
- `UPGRADE_NOTES.md`
- `.ai/specs/capabilities/telemetry-sql-sanitization.md`

**Non-goals:**
- Do not relocate `sanitize-sql.ts` to `@open-mercato/shared`.
- Do not weaken fail-closed redaction or `enhancedDatabaseReporting: false`.

## Implementation Plan

### Phase 1: Characterize existing behavior
- **1.1 Add characterization test for current `requestHook` behavior** — freeze current uncollapsed/unbounded `PG_INSTRUMENTATION_OPTIONS.requestHook` behavior in `packages/telemetry/src/__tests__/sanitize-sql.test.ts`, run `@open-mercato/telemetry` tests green on unchanged source, and commit alone.

### Phase 2: Tokenizer list collapsing and length bound
- **2.1 Implement `collapseLists`, `ARRAY[...]`, multi-row `VALUES`, and `maxScanBytes` in `sanitize-sql.ts`** — add `TRUNCATED_SQL_MARKER`, `collapseLists` (with `@deprecated collapseInLists` alias), `ARRAY[...]` collapse, multi-row `VALUES` collapse (nested parens, full quote/comment tokenization, tail preservation), and `O(maxScanBytes)` UTF-8 token-boundary truncation.
- **2.2 Add unit, edge-case, and linear-time tests** — cover `ARRAY[...]`, `VALUES`, `maxScanBytes`, `collapseInLists` alias, fail-closed guarantees, and 5,000-element linear-time benchmarks for `IN`, `ARRAY`, and `VALUES`.

### Phase 3: OTLP hook integration and upgrade notes
- **3.1 Enable `{ collapseLists: true, maxScanBytes: 65536 }` in `otlp-provider.ts` and update tests** — wire `PG_STATEMENT_MAX_SCAN_BYTES = 65_536` in `PG_INSTRUMENTATION_OPTIONS.requestHook`, update `requestHook` tests, verify `pg-pii-config.test.ts`, `pg-instrumentation.test.ts`, and `redacting-span-processor.test.ts`, and add `UPGRADE_NOTES.md` entry for `collapseInLists` deprecation.

### Phase 4: Archive Delta
- **4.1 Archive Delta into capability spec** — write `.ai/specs/capabilities/telemetry-sql-sanitization.md` from the spec Delta and commit as `docs(spec): archive delta of sanitize-sql-collapse-lists-and-length-bound`.

## Risks

- Tokenizer state errors could leak literals or over-redact valid long SQL; mitigated by keeping full tokenization in skipped `VALUES` rows, cutting strictly before straddling tokens, and comprehensive sentinel/fail-closed unit tests.
- Quadratic regressions on large `ARRAY`/`VALUES` inputs; mitigated by single-pass scanning, `text.length * 3 <= maxScanBytes` fast path, bounded lookahead slice, and 5,000-item timing tests.

## Progress

PR: #12187

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Characterize existing behavior

- [x] 1.1 Add characterization test for current `requestHook` behavior — 11152004ce

### Phase 2: Tokenizer list collapsing and length bound

- [x] 2.1 Implement `collapseLists`, `ARRAY[...]`, multi-row `VALUES`, and `maxScanBytes` in `sanitize-sql.ts` — 52a33a3691
- [x] 2.2 Add unit, edge-case, and linear-time tests — 1b0ef207b5

### Phase 3: OTLP hook integration and upgrade notes

- [x] 3.1 Enable `{ collapseLists: true, maxScanBytes: 65536 }` in `otlp-provider.ts` and update tests — 7978a41e7d

### Phase 4: Archive Delta

- [x] 4.1 Archive Delta into capability spec — fd3f73587a
