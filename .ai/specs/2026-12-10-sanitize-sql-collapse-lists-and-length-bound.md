# Collapse ARRAY/VALUES Lists and Bound Statement Length in `sanitizeSqlStatement`

Extends: .ai/specs/2026-04-29-telemetry-and-otel.md

## 📝 TLDR

Operators tracing Postgres traffic through `@open-mercato/telemetry` currently get high-cardinality, unbounded SQL attributes on `pg` spans: `sanitizeSqlStatement()` only collapses `IN (...)` lists when callers opt in (and the OTLP hook does not), leaves `ARRAY[...]` and multi-row `VALUES (...), (...)` uncollapsed, and scans arbitrarily large statements without a length bound. This spec proposes extending the single-pass tokenizer in `packages/telemetry/src/provider/sanitize-sql.ts` with a unified `collapseLists` option (preserving the deprecated IN-only `collapseInLists` option) that collapses `IN (...)`, `ARRAY[...]`, and multi-row `VALUES` lists, adding a token-boundary `maxScanBytes` bound with a ` /* truncated */` marker that never triggers fail-closed redaction, and enabling `{ collapseLists: true, maxScanBytes: 65536 }` in `PG_INSTRUMENTATION_OPTIONS.requestHook`.

## 📝 Overview

This specification targets platform operators and engineers running OTLP tracing via `@open-mercato/telemetry` against PostgreSQL workloads driven by MikroORM. Normalizing `IN (...)`, `ARRAY[...]`, and multi-row `VALUES` lists alongside a 64 KB token-boundary scan bound keeps exported `db.query.text` / `db.statement` attributes low-cardinality, bounded in CPU and payload size, and strictly PII-free.

> **Market Reference**: Follows OpenTelemetry SQL obfuscation conventions and PostgreSQL `pg_stat_statements` query normalization (collapsing repetitive literal lists into stable shapes and bounding exported statement text), while keeping a zero-dependency single-pass scanner tailored to MikroORM's inlined-literal SQL and fail-closed redaction contract.

## 📝 Problem Statement

`sanitizeSqlStatement()` (`packages/telemetry/src/provider/sanitize-sql.ts`) runs on every Postgres span in `PG_INSTRUMENTATION_OPTIONS.requestHook` (`packages/telemetry/src/provider/otlp-provider.ts:243-250`) to strip inlined MikroORM literals before statements leave the process. After #12105, two gaps block clean APM grouping and bounded request-path overhead:

1. **Unbounded statement cardinality.** Queries using `= ANY(ARRAY[1, 2, 3])` or bulk `INSERT ... VALUES (1, 'a'), (2, 'b'), ...` sanitize to `= ANY(ARRAY[?, ?, ?])` and `VALUES (?, ?), (?, ?), ...`. The attribute shape varies with element/row count, splitting the same query across many groups in Grafana/SigNoz and bloating spans. Meanwhile, `collapseInLists` exists but is not enabled in `PG_INSTRUMENTATION_OPTIONS.requestHook`.
2. **Unbounded scan length and span attribute size.** The tokenizer scans the entire input string with no byte cap and the repository sets no `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT`. A megabyte bulk insert pays full CPU cost on the request path and emits a megabyte span attribute.

**Non-goals:**
- Do not move `sanitize-sql.ts` to `@open-mercato/shared` (its only consumer is `otlp-provider.ts`; moving it would create a permanent shared contract without a second consumer).
- Do not change the fail-closed policy (`undefined` → `[redacted]` for unterminated strings, quoted identifiers, dollar-quotes, or block comments) or `enhancedDatabaseReporting: false`.

## 📝 Proposed Solution

Extend the existing single-pass scanner in `packages/telemetry/src/provider/sanitize-sql.ts` rather than introducing a second pass or an external SQL parser (preserving linear time and zero added runtime dependencies):

1. **Unified list collapsing with an IN-only compatibility option:**
   - Generalize the existing `inList` buffer (`state`, `count`, `buffer`) into a delimiter-parameterized literal-list buffer supporting both `IN (...)` (`(` / `)`) and `ARRAY[...]` (`[` / `]`).
   - Add a `VALUES` multi-row state machine: after the `values` keyword (not preceded by `.`), emit the first parenthesized row normally (tracking nested parentheses so function calls and inner `IN`/`ARRAY` lists stay intact); when `,` is followed by another `(`, enter skip mode that tokenizes subsequent rows with full fail-closed literal/comment/nesting handling without emitting them, then emits `, ...` once before any trailing clause (`ON CONFLICT`, `RETURNING`, `;`, `)`, or EOF).
   - Add `collapseLists?: boolean` (default `false`) to `SanitizeSqlOptions` and keep `collapseInLists?: boolean` as a `@deprecated` (`earliest-removal=0.12.0`) IN-only fallback. An explicit `collapseLists` controls all three list forms and takes precedence over `collapseInLists`.

2. **Token-boundary length bound (`maxScanBytes`):**
   - Add `maxScanBytes?: number` (default `undefined`, unbounded) to `SanitizeSqlOptions` and export `TRUNCATED_SQL_MARKER = ' /* truncated */'`.
   - When `maxScanBytes` is a finite non-negative number (floored via `Math.floor(maxScanBytes)`), fast-path `text.length * 3 <= maxScanBytes` (guaranteed to fit without counting); otherwise walk UTF-8 code points only until cumulative bytes exceed `maxScanBytes` to find the exact UTF-16 `scanLimitIndex` in `O(maxScanBytes)` without splitting surrogate pairs, and scan a bounded slice (`scanLimitIndex + 4` lookahead) when `scanLimitIndex < text.length` (`isBounded === true`) so regexes and helpers can inspect at most four UTF-16 code units beyond the emission boundary. If the bounded slice ends before the scanner can classify a token or prove it is complete, stop at the token start. Treat hitting `scanLimitIndex` as real EOF only when `scanLimitIndex === text.length` (`isBounded === false`, i.e., the bounded slice end equals the end of the original input).
   - Any token that starts before `scanLimitIndex` and finishes at or before `scanLimitIndex` is emitted normally. Any token (including strings, identifiers, dollar-quotes, numbers, placeholders, comments, or keywords) that straddles `scanLimitIndex` stops scanning **before** that token, flushes any in-progress `IN`/`ARRAY` literal list via `flushLiteralList(true)` — collapsing it to `?, ...` (`count > 1`) or `?` (`count === 1`) before ` /* truncated */` instead of flushing the raw `?, ?, ...` buffer — and finishes any completed/active `VALUES` state (emitting `, ...` if at least one extra row was skipped and omitting any dangling trailing comma/whitespace if truncated right after row 1's `,`), trims trailing whitespace, and appends ` /* truncated */` (or `/* truncated */` if output is empty).
   - Unterminated constructs that reach real EOF before `scanLimitIndex` still fail closed (`return undefined`). Valid long statements that hit `maxScanBytes` return the truncated sanitized string and never trigger `[redacted]`.

3. **OTLP provider wiring:**
   - Export `PG_STATEMENT_MAX_SCAN_BYTES = 65_536` from `packages/telemetry/src/provider/otlp-provider.ts` and pass `{ collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES }` in `PG_INSTRUMENTATION_OPTIONS.requestHook`.

**Alternatives considered:**
- *Sibling option (`collapseLiteralLists`) instead of `collapseLists`*: rejected because splitting `IN` from `ARRAY`/`VALUES` forces callers to flip two booleans for the same fingerprinting goal; a unified `collapseLists` gives new callers one option while the deprecated `collapseInLists` preserves its existing behavior.
- *Post-hoc string truncation (`output.slice(0, max)`) after full sanitization*: rejected because it still pays `O(input length)` CPU on multi-megabyte statements and risks cutting mid-token.

## 📝 Delta

### Capability: telemetry-sql-sanitization

#### ADDED Requirement: Collapse ARRAY literal lists
The system SHALL collapse comma-separated literal lists inside `ARRAY[...]` constructors into `ARRAY[?]` when `collapseLists` is enabled, while preserving non-literal expressions, empty `ARRAY[]`, bind placeholders (`$1`), and fail-closed redaction on unterminated literals.

##### Scenario: Collapse numeric and string ARRAY literal lists
- WHEN `sanitizeSqlStatement("select * from t where id = ANY(ARRAY[1, 2, 3]) and tag = ANY(ARRAY['a', 'b'])", { collapseLists: true })` is called
- THEN it returns `'select * from t where id = ANY(ARRAY[?]) and tag = ANY(ARRAY[?])'`

##### Scenario: Leave placeholders, empty arrays, and non-literal arrays intact
- WHEN `sanitizeSqlStatement("select * from t where id = ANY($1) and tags = ARRAY[]::text[] and cols = ARRAY[1, col_a, 2]", { collapseLists: true })` is called
- THEN it returns `'select * from t where id = ANY($1) and tags = ARRAY[]::text[] and cols = ARRAY[?, col_a, ?]'`

#### ADDED Requirement: Collapse multi-row VALUES clauses
The system SHALL collapse multi-row `VALUES (...), (...), ...` clauses into the first sanitized row followed by `, ...` when `collapseLists` is enabled, preserving single-row `VALUES`, trailing clauses (`ON CONFLICT`, `RETURNING`, `;`, enclosing CTE/subquery parentheses), nested parentheses and quoted strings inside skipped rows, and fail-closed redaction on unterminated constructs inside skipped rows.

##### Scenario: Collapse multi-row INSERT VALUES while preserving trailing clauses
- WHEN `sanitizeSqlStatement("insert into \"t\" (\"a\", \"b\") values (1, 'a'), (2, 'b'), (3, 'c') on conflict (\"a\") do nothing returning \"id\"", { collapseLists: true })` is called
- THEN it returns `'insert into "t" ("a", "b") values (?, ?), ... on conflict ("a") do nothing returning "id"'`

##### Scenario: Fail closed on malformed literal in a skipped VALUES row
- WHEN `sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'unterminated", { collapseLists: true })` is called
- THEN it returns `undefined`

#### ADDED Requirement: Token-boundary statement length bound
The system SHALL bound SQL scanning to `maxScanBytes` UTF-8 bytes when configured, stopping before any token that straddles the limit, appending ` /* truncated */` (or `/* truncated */` when no complete token fits), paying at most `O(maxScanBytes)` scan cost, and never returning `undefined` (`[redacted]`) solely because a valid statement exceeded the bound.

##### Scenario: Bound a 1 MB bulk insert without redacting
- WHEN `sanitizeSqlStatement` is called on a 1 MB valid multi-row `INSERT` with `{ maxScanBytes: 65536 }` (with or without `collapseLists: true`)
- THEN it returns a bounded string ending with `' /* truncated */'`, never `undefined` or `'[redacted]'`, and never contains any leaked literal value

##### Scenario: Cut before a string literal straddling maxScanBytes
- WHEN `sanitizeSqlStatement("select 'secret-straddling-value' from t", { maxScanBytes: 15 })` is called
- THEN the cut happens before the string literal and it returns `'select /* truncated */'`

#### MODIFIED Requirement: OTLP Postgres requestHook statement sanitization
The system SHALL sanitize `query.text` in `PG_INSTRUMENTATION_OPTIONS.requestHook` with `{ collapseLists: true, maxScanBytes: 65536 }` and fall back to `REDACTED_SQL_STATEMENT` (`'[redacted]'`) when `sanitizeSqlStatement` returns `undefined`.

##### Scenario: OTLP requestHook collapses lists and bounds long statements
- WHEN `PG_INSTRUMENTATION_OPTIONS.requestHook` runs on a query containing `IN (...)`, `ARRAY[...]`, multi-row `VALUES`, or a statement exceeding 65,536 bytes
- THEN both `db.query.text` and `db.statement` receive the collapsed and/or bounded sanitized statement while `enhancedDatabaseReporting` remains `false`

Frozen by: `packages/telemetry/src/__tests__/sanitize-sql.test.ts`

## 📝 Architecture

Primary package: `@open-mercato/telemetry` (no new packages, no cross-module dependencies, no new npm dependencies).

- `packages/telemetry/src/provider/sanitize-sql.ts`: self-contained single-pass SQL tokenizer and literal sanitizer.
  - Exported constants: `REDACTED_SQL_STATEMENT = '[redacted]'`, `TRUNCATED_SQL_MARKER = ' /* truncated */'`.
  - Exported interface: `SanitizeSqlOptions` (`collapseLists?`, `@deprecated collapseInLists?`, `maxScanBytes?`).
  - Exported function: `sanitizeSqlStatement(text: string, options?: SanitizeSqlOptions): string | undefined`.
- `packages/telemetry/src/provider/otlp-provider.ts`: sole in-repo consumer; exports `PG_STATEMENT_MAX_SCAN_BYTES = 65_536` and passes `{ collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES }` in `PG_INSTRUMENTATION_OPTIONS.requestHook`.
- `packages/telemetry/src/__tests__/sanitize-sql.test.ts`: unit, edge-case, `requestHook`, and linear-time performance tests.
- `packages/telemetry/src/__tests__/pg-instrumentation.test.ts`: child-process E2E regression tests against live `PgInstrumentation` and compiled `dist/`.
- `packages/telemetry/README.md` and `UPGRADE_NOTES.md`: operator documentation and upgrade notes for list collapsing, 64 KB bounding, and `collapseInLists` deprecation.

## 📝 Data Models

N/A — pure in-memory SQL sanitizer; no database entities, columns, or migrations.

## 📝 API Contracts

```ts
// packages/telemetry/src/provider/sanitize-sql.ts
export const REDACTED_SQL_STATEMENT = '[redacted]'
export const TRUNCATED_SQL_MARKER = ' /* truncated */'

export interface SanitizeSqlOptions {
  collapseLists?: boolean
  /** @deprecated Use `collapseLists` instead (`earliest-removal=0.12.0`). */
  collapseInLists?: boolean
  maxScanBytes?: number
}

export function sanitizeSqlStatement(
  text: string,
  options?: SanitizeSqlOptions,
): string | undefined

// packages/telemetry/src/provider/otlp-provider.ts
export const PG_STATEMENT_ATTRIBUTE_KEYS = ['db.query.text', 'db.statement'] as const
export const PG_STATEMENT_MAX_SCAN_BYTES = 65_536
export const PG_INSTRUMENTATION_OPTIONS: PgInstrumentationConfig // requestHook calls sanitizeSqlStatement(query.text, { collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES }) ?? REDACTED_SQL_STATEMENT
```

- Default options (`undefined` or `{}`): `collapseLists` is `false`, `maxScanBytes` is unbounded — existing direct callers see byte-for-byte identical output.
- Option precedence: IN collapsing uses `collapseLists ?? collapseInLists ?? false`; ARRAY and VALUES collapsing require `collapseLists === true`. Thus `{ collapseInLists: true }` (with `collapseLists` omitted) is IN-only, `{ collapseLists: false, collapseInLists: true }` collapses nothing, and `{ collapseLists: true, collapseInLists: false }` collapses `IN`, `ARRAY`, and `VALUES`.
- `maxScanBytes` edge values:
  - Non-finite values (`undefined`, `NaN`, `Infinity`, `-Infinity`) mean unbounded scanning.
  - Finite values `<= 0` clamp to `0` (empty string returns `''`, non-empty string returns `'/* truncated */'`).
  - Finite positive fractional values are floored via `Math.floor(maxScanBytes)`.
  - Exact-fit inputs (`Buffer.byteLength(text, 'utf8') === maxScanBytes`) do not truncate (`scanLimitIndex === text.length`).
- `VALUES` post-comma truncation: when truncation occurs immediately after row 1's trailing `,` (before row 2 opens), the trailing comma/whitespace buffer is suppressed and output is `insert into t values (?, ?) /* truncated */` (no stray trailing comma).

## 📝 Edge Cases & Failure Scenarios

| Edge Case | Expected Behavior |
|---|---|
| `t.array[1]` or `t.values` (preceded by `.`) | Not treated as `ARRAY[` or `VALUES` keyword; emitted verbatim. |
| `"array"[1]` or `"values" (1)` (quoted identifiers) | Quoted identifiers reset keyword state; not collapsed. |
| `ARRAY[]::text[]` (empty array) | `count === 0` prevents collapse; preserved as `ARRAY[]::text[]`. |
| `ARRAY[1, col_a, 2]` or `ARRAY(SELECT 1)` | Non-literal expression flushes buffer; `ARRAY(...)` with `(` is not an `ARRAY[...]` list. |
| `VALUES (1, 'a')` (single row) | No `, ...` marker emitted; preserved as `VALUES (?, ?)`. |
| `VALUES (1, coalesce(2, 3)), (4, now())` | Nested parentheses tracked in both first row and skipped rows. |
| `VALUES (1, 'a'), (2, ') still string'), (3, 'c')` | Quoted `)` inside skipped row does not close the row prematurely. |
| `VALUES (1, x IN (2, 3)), (4, x IN (5, 6))` | Inner `IN (...)` increments/decrements `valuesParenDepth` so row 1 does not close early. |
| `WITH v(a) AS (VALUES (1), (2)) SELECT * FROM v` | Enclosing `)` exits `VALUES` state, emitting `VALUES (?), ...)` cleanly; any non-`(` token after `VALUES` or after a row's trailing `,` flushes preserved whitespace/comma and resets `VALUES` state. |
| Truncation inside an in-progress `IN`/`ARRAY` literal list | `flushLiteralList(true)` collapses the pending literal list to `?, ...` (`count > 1`) or `?` (`count === 1`) — zero raw literals — before appending ` /* truncated */`. |
| `VALUES (1, 'a'), (2, 'unterminated` | Skipped row still tokenizes strings and fails closed (`undefined`). |
| Multi-byte UTF-8 / emoji straddling `maxScanBytes` | `findUtf8ByteLimitIndex` stops on a valid UTF-16 code-point boundary `<= maxScanBytes` without splitting surrogate pairs. |
| `U&'...' UESCAPE '...'` / `U&'...' UESCAPE'!'` or `E'...'` or `$tag$...$tag$` straddling `maxScanBytes` | Cut happens before the entire literal; zero literal bytes leak. |
| Unterminated quote/comment before `maxScanBytes` | When the bounded slice end equals the original input end (`scanLimitIndex === text.length`, real EOF) → returns `undefined` (fail closed); when `scanLimitIndex < text.length`, hitting `scanLimitIndex` truncates cleanly before the straddling construct. |
| Long dollar-quote opening tag straddles the boundary | Stop at the initial dollar sign even when the closing dollar sign of the opening tag lies beyond the lookahead. |
| 1 MB string literal starting before `maxScanBytes` | Bounded slice (`limit + lookahead`) stops in `O(maxScanBytes)` and cuts before the literal. |

## 📝 Migration & Backward Compatibility

`packages/telemetry/package.json` exposes `./*/*` (`@open-mercato/telemetry/provider/sanitize-sql`), making `SanitizeSqlOptions` and `sanitizeSqlStatement` reachable external surfaces under `BACKWARD_COMPATIBILITY.md` §2/§3/§4:

- **Additive fields:** `collapseLists?: boolean` and `maxScanBytes?: number` are optional; omitting them preserves the prior default behavior (`collapseLists: false`, unbounded scan).
- **Deprecation bridge (`collapseInLists`):** kept as an IN-only fallback with `@deprecated` and `earliest-removal=0.12.0`. Document in `UPGRADE_NOTES.md` that enabling `collapseLists` opts into all three forms.
- **Import path preserved:** `packages/telemetry/src/provider/sanitize-sql.ts` stays in place; no import path moves or removals.
- **OTLP hook behavior change:** `PG_INSTRUMENTATION_OPTIONS.requestHook` now enables `{ collapseLists: true, maxScanBytes: 65536 }`. Rollback is a one-line options revert in `otlp-provider.ts` with no schema or data migration impact.

## 📝 Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual Risk |
|---|---|---|---|---|
| Tokenizer bug leaks literal value into span when collapsing `ARRAY`/`VALUES` or truncating | High | `@open-mercato/telemetry` (`sanitize-sql.ts`, OTLP `pg` spans) | Single-pass tokenization remains active inside skipped `VALUES` rows; straddling tokens are cut *before* the token starts; fail-closed paths remain intact before `maxScanBytes`; unit and `PgInstrumentation` E2E tests assert sentinel strings never appear in output. | Low — malformed SQL with unusual Postgres syntax past `maxScanBytes` is never emitted because scanning stops before the limit. |
| Valid long statement falsely turns into `[redacted]` on truncation | Medium | `@open-mercato/telemetry` (`sanitize-sql.ts`, OTLP `pg` spans) | Distinguish hitting `scanLimitIndex` (`'truncated'`) from hitting real EOF (`undefined`); dedicated 1 MB bulk-insert, 1 MB single-string-literal, and straddling-literal tests verify non-`undefined` output ending in ` /* truncated */`. | Low. |
| Quadratic (`O(n²)`) regression on large `ARRAY[5000]`, 5000-row `VALUES`, or multi-MB literals | Medium | `@open-mercato/telemetry` (`sanitize-sql.ts`, request-path latency) | Avoid `text.slice` inside loops; compute bounded slice once in `O(maxScanBytes)`; assert linear/bounded timing on 5,000-element `IN`/`ARRAY`/`VALUES` and 1 MB bulk-insert / single-string-literal inputs. | Low. |
| Unintended collapse of column/CTE/subquery syntax (`t.array[1]`, `t.values`, `WITH (VALUES ...)`) or `VALUES` edge syntax (comments between rows, post-comma truncation) | Medium | `@open-mercato/telemetry` (`sanitize-sql.ts`) | Require non-dot predecessor, track paren depth across nested constructs, buffer comments/whitespace between `VALUES` rows, suppress dangling comma on truncation, and cover all edge cases in unit tests. | Low. |
| Legacy `{ collapseInLists: true }` fingerprint drift during deprecation window | High | External callers of `@open-mercato/telemetry/provider/sanitize-sql` | Keep `collapseInLists` IN-only when `collapseLists` is omitted, honor explicit `collapseLists` precedence, and pin all four option combinations in `sanitize-sql.test.ts`. | Low. |
| OTLP `requestHook` normalization shifts existing APM query-grouping dashboards/alerts | Medium | Operators using OTLP tracing (Grafana/SigNoz/New Relic) | Document list collapsing, 64 KB truncation, grouping shift, and one-line rollback in `UPGRADE_NOTES.md` and `packages/telemetry/README.md`. | Low. |
| `pg-instrumentation.test.ts` runs against stale compiled `dist/` | Medium | `@open-mercato/telemetry` CI & local verification | Require `yarn workspace @open-mercato/telemetry build` before `yarn workspace @open-mercato/telemetry test` in Phase 3 exit gates and README/AGENTS validation guidance. | Low. |

## 📋 Phasing

- **Phase 1: Characterize existing behavior** — freeze current `PG_INSTRUMENTATION_OPTIONS.requestHook` behavior with a characterization test committed on unchanged code.
- **Phase 2: Tokenizer list collapsing and length bound** — implement `collapseLists` (with deprecated IN-only `collapseInLists` fallback), `ARRAY[...]`, multi-row `VALUES`, and `maxScanBytes` token-boundary truncation in `sanitize-sql.ts` with comprehensive unit and linear-time tests.
- **Phase 3: OTLP hook integration and upgrade notes** — wire `{ collapseLists: true, maxScanBytes: 65536 }` in `otlp-provider.ts`, update `requestHook` tests, verify `pg-pii-config.test.ts` and `redacting-span-processor.test.ts`, and document the `collapseInLists` deprecation in `UPGRADE_NOTES.md`.
- **Phase 4: Archive Delta** — create `.ai/specs/capabilities/telemetry-sql-sanitization.md` from this spec's Delta section.

## 📋 Implementation Plan

### Phase 1: Characterize existing behavior
- **Depends on:** None
- **Exit gate:** `yarn workspace @open-mercato/telemetry test`
1. **1.1 Add characterization test for current `requestHook` behavior** — in `packages/telemetry/src/__tests__/sanitize-sql.test.ts`, add a test pinning current uncollapsed/unbounded `PG_INSTRUMENTATION_OPTIONS.requestHook` behavior, run `yarn workspace @open-mercato/telemetry test` green on unchanged source, and commit alone.

### Phase 2: Tokenizer list collapsing and length bound
- **Depends on:** Phase 1
- **Exit gate:** `yarn workspace @open-mercato/telemetry build && yarn workspace @open-mercato/telemetry test`
2. **2.1 Implement `collapseLists`, `ARRAY[...]`, multi-row `VALUES`, and `maxScanBytes` in `sanitize-sql.ts`** — update `packages/telemetry/src/provider/sanitize-sql.ts` with `TRUNCATED_SQL_MARKER`, `collapseLists` (keeping `@deprecated collapseInLists`), generalized `IN`/`ARRAY` literal-list collapsing, `VALUES` multi-row collapsing with full nested-paren and fail-closed quote/comment scanning, and `O(maxScanBytes)` UTF-8 token-boundary truncation.
3. **2.2 Add unit, edge-case, and linear-time tests** — expand `packages/telemetry/src/__tests__/sanitize-sql.test.ts` to cover `ARRAY[...]` (numeric, string, `ANY($1)`, empty, non-literal, `t.array[1]`), multi-row `VALUES` (`ON CONFLICT`/`RETURNING`, single-row, CTE/subquery, nested parens, quoted `)`, comments between rows, post-comma truncation, fail-closed unterminated literal in skipped row), `maxScanBytes` (1 MB bulk insert with/without collapse, 1 MB single string literal `O(maxScanBytes)` timing, straddling string/identifier/dollar-quote/comment/`UESCAPE`/UTF-8, exact boundary, `-Infinity`, fractional, fail-closed before limit), IN-only behavior with the legacy option and all four `{ collapseLists, collapseInLists }` precedence combinations, and 5,000-element linear-time checks for `IN`, `ARRAY`, and `VALUES`.

### Phase 3: OTLP hook integration, E2E probe, and operator docs
- **Depends on:** Phase 2
- **Exit gate:** `yarn workspace @open-mercato/telemetry build && yarn workspace @open-mercato/telemetry test && yarn typecheck` (`build` MUST run before `test` because `pg-instrumentation.test.ts` imports compiled `dist/` in a child Node process)
4. **3.1 Enable `{ collapseLists: true, maxScanBytes: 65536 }` in `otlp-provider.ts`, add E2E assertions, and update docs** — wire `PG_STATEMENT_MAX_SCAN_BYTES = 65_536` and `{ collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES }` in `PG_INSTRUMENTATION_OPTIONS.requestHook`, update the `requestHook` characterization/unit tests in `sanitize-sql.test.ts`, extend `packages/telemetry/src/__tests__/pg-instrumentation.test.ts` with `IN`/`ARRAY`/multi-row `VALUES`/>64 KB E2E assertions, verify `pg-pii-config.test.ts` and `redacting-span-processor.test.ts`, update `packages/telemetry/README.md` (`Security and privacy`), and document both the `collapseInLists` deprecation and OTLP `requestHook` statement-shape change in `UPGRADE_NOTES.md`.

### Phase 4: Archive Delta
- **Depends on:** Phase 3
- **Exit gate:** Verify `.ai/specs/capabilities/telemetry-sql-sanitization.md` matches `## 📝 Delta`
5. **4.1 Archive Delta into capability spec** — write `.ai/specs/capabilities/telemetry-sql-sanitization.md` applying all `ADDED` and `MODIFIED` requirements from `## 📝 Delta` and commit as `docs(spec): archive delta of sanitize-sql-collapse-lists-and-length-bound`.

## Final Compliance Report — 2026-12-10

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/telemetry/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | `collapseLists` and `maxScanBytes` are additive optional fields; `collapseInLists` stays as a deprecated IN-only bridge (`earliest-removal=0.12.0`) with `UPGRADE_NOTES.md` entry. |
| root `AGENTS.md` | Keep changes minimal, focused, and integrated through real call sites | Compliant | Scoped strictly to `sanitize-sql.ts`, `otlp-provider.ts`, tests, and docs; no file relocation. |
| `packages/telemetry/AGENTS.md` | Never emit PII, credentials, record content, or SQL parameters | Compliant | Skipped `VALUES` rows keep full literal/comment tokenization and fail-closed redaction; truncation cuts strictly before straddling tokens. |
| `packages/telemetry/AGENTS.md` | Do not change `pg` `enhancedDatabaseReporting: false` guard | Compliant | Explicitly unchanged and asserted by `pg-pii-config.test.ts`. |
| `packages/telemetry/AGENTS.md` | OpenTelemetry packages imported only in `otlp-provider.ts` and `BrowserTelemetry.tsx` | Compliant | `sanitize-sql.ts` has zero external imports. |
| root `AGENTS.md` | UI/DB/Event/Encryption rules | N/A | Pure backend string sanitizer with no UI, database schema, events, or persisted entities. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Delta scenarios match API contracts and edge cases | Pass | Every `ADDED`/`MODIFIED` requirement maps to concrete options and unit tests. |
| Risks cover truncation, fail-closed PII, and performance | Pass | All four risk scenarios have explicit mitigations and test assertions. |
| Phasing and Implementation Plan cover characterization + archive | Pass | Phase 1 characterizes `requestHook`; Phase 4 archives the Delta. |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for implementation.

## Changelog

### 2026-12-10 — Initial specification
- Authored specification for FR #12178 extending `.ai/specs/2026-04-29-telemetry-and-otel.md`.

### 2026-12-10 — Review revisions
- Preserved IN-only behavior for legacy callers and clarified conservative truncation at the lookahead boundary.

### Review — 2026-12-10
- **Reviewer**: Agent (fresh-context scope reviewer)
- **Security**: Passed (clarified in-progress list buffer flush and non-`(` `VALUES` reset)
- **Performance**: Passed (fast-path `text.length * 3 <= maxScanBytes` + bounded `scanLimitIndex + 4` slice)
- **Cache**: N/A
- **Commands**: N/A
- **Risks**: Passed
- **Verdict**: Approved (Scope Cohesion §1: PASS)

### 2026-12-10 — Implementation shipped (PR #12187)
- Shipped `collapseLists`, `ARRAY[...]` / multi-row `VALUES` collapsing, `maxScanBytes` token-boundary truncation, `PG_STATEMENT_MAX_SCAN_BYTES = 65_536`, OTLP `requestHook` wiring, `UPGRADE_NOTES.md` entry, and `.ai/specs/capabilities/telemetry-sql-sanitization.md` for FR #12178.

### 2026-12-10 — Post-merge audit follow-up
- Resolved remaining P2/P3 pre-implementation audit findings (`#12184#issuecomment-7592242350`) and post-merge discrepancies: aligned `UESCAPE_PATTERN` / `UESCAPE_PREFIX_PATTERN` for optional whitespace before `'` and `\f`, added 1 MB single-string-literal timing and edge-case assertions in `sanitize-sql.test.ts`, added live `PgInstrumentation` E2E regression coverage in `pg-instrumentation.test.ts`, updated `packages/telemetry/README.md` and `UPGRADE_NOTES.md`, and synchronized this spec (`Overview`, `Data Models`, `API Contracts`, `flushLiteralList(true)` truncation behavior, EOF harmonization, `Risks & Impact Review`, and per-phase `Depends on` / `Exit gate`).
