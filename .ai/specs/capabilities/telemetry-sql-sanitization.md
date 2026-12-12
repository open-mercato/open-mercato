# Capability: telemetry-sql-sanitization

Sanitizes Postgres SQL statements for OTLP telemetry spans so operators see stable, bounded query shapes without leaking literal PII values.

## Requirement: Collapse ARRAY literal lists
The system SHALL collapse comma-separated literal lists inside `ARRAY[...]` constructors into `ARRAY[?]` when `collapseLists` is enabled, while preserving non-literal expressions, empty `ARRAY[]`, bind placeholders (`$1`), and fail-closed redaction on unterminated literals.

### Scenario: Collapse numeric and string ARRAY literal lists
- WHEN `sanitizeSqlStatement("select * from t where id = ANY(ARRAY[1, 2, 3]) and tag = ANY(ARRAY['a', 'b'])", { collapseLists: true })` is called
- THEN it returns `'select * from t where id = ANY(ARRAY[?]) and tag = ANY(ARRAY[?])'`

### Scenario: Leave placeholders, empty arrays, and non-literal arrays intact
- WHEN `sanitizeSqlStatement("select * from t where id = ANY($1) and tags = ARRAY[]::text[] and cols = ARRAY[1, col_a, 2]", { collapseLists: true })` is called
- THEN it returns `'select * from t where id = ANY($1) and tags = ARRAY[]::text[] and cols = ARRAY[?, col_a, ?]'`

Source: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md

## Requirement: Collapse bind placeholder lists
The system SHALL collapse `IN (...)` and `ARRAY[...]` lists made of `$N` bind placeholders (alone or mixed with literals) into `IN (?)` / `ARRAY[?]` when `collapseLists` is enabled (`IN` only under the deprecated `collapseInLists`), and SHALL renumber every later `$n` with `n` above a collapsed list's highest placeholder by that list's placeholder span when its bind indices are consecutive, ascending, and above the previously shifted ranges, so trailing placeholders do not depend on list length. Lone `$1`, `= ANY($1)`, non-collapsing lists, and statements with no collapsed list keep their numbering.

### Scenario: Collapse a placeholder list and renumber trailing placeholders
- WHEN `sanitizeSqlStatement("select * from t where a = $1 and id in ($2, $3, $4) and tenant_id = $5", { collapseLists: true })` is called
- THEN it returns `'select * from t where a = $1 and id in (?) and tenant_id = $3'`, the same as for a two-item list

Source: issue #12353

## Requirement: Collapse multi-row VALUES clauses
The system SHALL collapse multi-row `VALUES (...), (...), ...` clauses into the first sanitized row followed by `, ...` when `collapseLists` is enabled, preserving single-row `VALUES`, trailing clauses (`ON CONFLICT`, `RETURNING`, `;`, enclosing CTE/subquery parentheses), nested parentheses and quoted strings inside skipped rows, and fail-closed redaction on unterminated constructs inside skipped rows.

### Scenario: Collapse multi-row INSERT VALUES while preserving trailing clauses
- WHEN `sanitizeSqlStatement("insert into \"t\" (\"a\", \"b\") values (1, 'a'), (2, 'b'), (3, 'c') on conflict (\"a\") do nothing returning \"id\"", { collapseLists: true })` is called
- THEN it returns `'insert into "t" ("a", "b") values (?, ?), ... on conflict ("a") do nothing returning "id"'`

### Scenario: Fail closed on malformed literal in a skipped VALUES row
- WHEN `sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'unterminated", { collapseLists: true })` is called
- THEN it returns `undefined`

Source: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md

## Requirement: Token-boundary statement length bound
The system SHALL bound SQL scanning to `maxScanBytes` UTF-8 bytes when configured, stopping before any token that straddles the limit, appending ` /* truncated */` (or `/* truncated */` when no complete token fits), paying at most `O(maxScanBytes)` scan cost, and never returning `undefined` (`[redacted]`) solely because a valid statement exceeded the bound.

### Scenario: Bound a 1 MB bulk insert without redacting
- WHEN `sanitizeSqlStatement` is called on a 1 MB valid multi-row `INSERT` with `{ maxScanBytes: 65536 }` (with or without `collapseLists: true`)
- THEN it returns a bounded string ending with `' /* truncated */'`, never `undefined` or `'[redacted]'`, and never contains any leaked literal value

### Scenario: Cut before a string literal straddling maxScanBytes
- WHEN `sanitizeSqlStatement("select 'secret-straddling-value' from t", { maxScanBytes: 15 })` is called
- THEN the cut happens before the string literal and it returns `'select /* truncated */'`

Source: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md

## Requirement: OTLP Postgres requestHook statement sanitization
The system SHALL sanitize `query.text` in `PG_INSTRUMENTATION_OPTIONS.requestHook` with `{ collapseLists: true, maxScanBytes: 65536 }` and fall back to `REDACTED_SQL_STATEMENT` (`'[redacted]'`) when `sanitizeSqlStatement` returns `undefined`.

### Scenario: OTLP requestHook collapses lists and bounds long statements
- WHEN `PG_INSTRUMENTATION_OPTIONS.requestHook` runs on a query containing `IN (...)`, `ARRAY[...]`, multi-row `VALUES`, or a statement exceeding 65,536 bytes
- THEN both `db.query.text` and `db.statement` receive the collapsed and/or bounded sanitized statement while `enhancedDatabaseReporting` remains `false`

Source: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md
