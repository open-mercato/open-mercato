import { PostgreSqlPlatform } from '@mikro-orm/postgresql'
import { TRUNCATED_SQL_MARKER, sanitizeSqlStatement } from '../provider/sanitize-sql'
import {
  PG_INSTRUMENTATION_OPTIONS,
  PG_STATEMENT_ATTRIBUTE_KEYS,
  PG_STATEMENT_MAX_SCAN_BYTES,
} from '../provider/otlp-provider'

const SENTINEL = 'pii-sentinel-value'
const platform = new PostgreSqlPlatform()

describe('sanitizeSqlStatement', () => {
  it('strips values MikroORM inlines into an insert, keeping the shape', () => {
    const formatted = platform.formatQuery(
      'insert into "comments" ("tenant_id", "body", "attempts", "is_public", "created_at") values (?, ?, ?, ?, ?) returning "id"',
      ['c68d875e-b431-48c4-85ef-a8ce6d1c5540', SENTINEL, 42, true, new Date('2026-11-18T08:04:43.385Z')],
    )
    expect(formatted).toContain(SENTINEL)
    expect(sanitizeSqlStatement(formatted)).toBe(
      'insert into "comments" ("tenant_id", "body", "attempts", "is_public", "created_at") values (?, ?, ?, ?, ?) returning "id"',
    )
  })

  it('strips an id literal from a MikroORM findOne-style select', () => {
    const formatted = platform.formatQuery(
      'select "s0".* from "sessions" as "s0" where "s0"."id" = ? and "s0"."user_id" = ? limit ?',
      [SENTINEL, '405da1c6-ddf1-4c4b-9f1e-a7cdead1749c', 1],
    )
    const sanitized = sanitizeSqlStatement(formatted)
    expect(sanitized).toBe('select "s0".* from "sessions" as "s0" where "s0"."id" = ? and "s0"."user_id" = ? limit ?')
    expect(sanitized).not.toContain(SENTINEL)
  })

  it('strips escape strings that MikroORM emits for values with quotes and backslashes', () => {
    const formatted = platform.formatQuery('update "notes" set "body" = ? where "id" = ?', [`O'Brien \\ ${SENTINEL} '`, 7])
    expect(formatted).toContain(" E'")
    expect(sanitizeSqlStatement(formatted)).toBe('update "notes" set "body" =  ? where "id" = ?')
  })

  it('strips JSON and array literals', () => {
    const formatted = platform.formatQuery('select * from "t" where "data" @> ? and "id" in (?)', [
      JSON.stringify({ email: SENTINEL }),
      [SENTINEL, 'other'],
    ])
    const sanitized = sanitizeSqlStatement(formatted)
    expect(sanitized).toBe('select * from "t" where "data" @> ? and "id" in (?, ?)')
  })

  it('keeps placeholders, quoted identifiers, and numbers inside identifiers', () => {
    const statement = `select "u1"."id", t0.x$1 from "it's ""odd"""."x" as t0 where id = $1 and n = $12`
    expect(sanitizeSqlStatement(statement)).toBe(statement)
  })

  it('strips numeric, boolean, prefixed and dollar-quoted literals', () => {
    expect(sanitizeSqlStatement("select 1, -2.5, .5e3, TRUE, false, B'0101', X'ff', N'abc', $$x$$, $tag$y$tag$")).toBe(
      'select ?, -?, ?, ?, ?, ?, ?, ?, ?, ?',
    )
  })

  it('strips non-decimal, underscored and suffixed numbers whole', () => {
    expect(sanitizeSqlStatement('select 0x1F, 0o17, 0b101, 1_000_000, 123abc, 1.5e3')).toBe('select ?, ?, ?, ?, ?, ?')
  })

  it('strips dollar-quoted strings with non-ASCII tags and keeps non-ASCII identifiers whole', () => {
    expect(sanitizeSqlStatement(`select $é$ ${SENTINEL} $é$ from zamówienia1`)).toBe('select ? from zamówienia1')
  })

  it.each(['$🔐$', '$e\u0301$', '$€$'])('strips Postgres high-bit dollar tags: %s', (tag) => {
    expect(sanitizeSqlStatement(`select ${tag}${SENTINEL}${tag}`)).toBe('select ?')
    expect(sanitizeSqlStatement(`select ${tag}${SENTINEL}`)).toBeUndefined()
  })

  it('keeps non-ASCII identifier characters adjacent to dollar signs whole', () => {
    const statement = 'select 🔐$1, e\u0301$2 from t'
    expect(sanitizeSqlStatement(statement)).toBe(statement)
  })

  it('drops nested block comments in full', () => {
    expect(sanitizeSqlStatement(`select 1 /* outer /* inner */ ${SENTINEL} */ from t`)).toBe('select ?   from t')
  })

  it('drops comments, which can carry arbitrary text', () => {
    expect(sanitizeSqlStatement(`select 1 -- ${SENTINEL}\nfrom t /* ${SENTINEL} */ where a = b`)).toBe(
      'select ? \nfrom t   where a = b',
    )
  })

  it.each([
    `select '${SENTINEL}`,
    `select E'${SENTINEL}\\'`,
    `select U&'${SENTINEL}`,
    `select u&'${SENTINEL}`,
    `select U&'d!0061t' UESCAPE '!`,
    `select U&'d!0061t' UESCAPE'!`,
    'select "unterminated',
    `select $$${SENTINEL}`,
    `select 1 /* ${SENTINEL}`,
    `select 1 /* a /* b */ ${SENTINEL}`,
  ])('fails closed on %s', (text) => {
    expect(sanitizeSqlStatement(text)).toBeUndefined()
  })

  it('strips PostgreSQL U& Unicode string literals and optional UESCAPE clauses', () => {
    expect(sanitizeSqlStatement(`select U&'d\\0061t\\+000061', u&'it''s ${SENTINEL}'`)).toBe('select ?, ?')
    expect(sanitizeSqlStatement(`select U&'d!0061t!+000061' UESCAPE '!'`)).toBe('select ?')
    expect(sanitizeSqlStatement(`select U&'d!0061t!+000061' UESCAPE'!'`)).toBe('select ?')
    expect(sanitizeSqlStatement(`select u&'abc' uescape '#'`)).toBe('select ?')
    expect(sanitizeSqlStatement(`select U&'d!0061t'\fUESCAPE\f'!' from t`)).toBe('select ? from t')
    expect(sanitizeSqlStatement(`select U&'d!0061t'\fUESCAPE'!' from t`)).toBe('select ? from t')
    // Backslash does not escape single quotes in U&'...' (standard SQL quoting)
    expect(sanitizeSqlStatement(`select U&'trailing\\' from t`)).toBe('select ? from t')
    // Respects identifier boundary before U&'...'
    expect(sanitizeSqlStatement(`select fooU&'${SENTINEL}' from t`)).toBe('select fooU&? from t')
  })

  it('collapses IN literal lists only when collapseInLists is enabled', () => {
    const query = `select * from "users" where "id" in (1, 2, 3, 4) and "tag" not in ('${SENTINEL}', E'b', U&'c')`
    expect(sanitizeSqlStatement(query)).toBe(
      'select * from "users" where "id" in (?, ?, ?, ?) and "tag" not in (?, ?, ?)',
    )
    expect(sanitizeSqlStatement(query, { collapseInLists: false })).toBe(
      'select * from "users" where "id" in (?, ?, ?, ?) and "tag" not in (?, ?, ?)',
    )
    expect(sanitizeSqlStatement(query, { collapseInLists: true })).toBe(
      'select * from "users" where "id" in (?) and "tag" not in (?)',
    )
  })

  it('handles collapseInLists edge cases without corrupting subqueries, identifiers, or malformed SQL', () => {
    expect(
      sanitizeSqlStatement('select * from t where id in (select id from other where x = 1)', { collapseInLists: true }),
    ).toBe('select * from t where id in (select id from other where x = ?)')
    expect(
      sanitizeSqlStatement('select * from t where id in (1, col_a, 2)', { collapseInLists: true }),
    ).toBe('select * from t where id in (?, col_a, ?)')
    expect(
      sanitizeSqlStatement('select "in (1, 2)" from t where id in /* comment */ (1, 2)', { collapseInLists: true }),
    ).toBe('select "in (1, 2)" from t where id in   (?)')
    expect(
      sanitizeSqlStatement('select * from t where id in (1, )', { collapseInLists: true }),
    ).toBe('select * from t where id in (?, )')
    expect(
      sanitizeSqlStatement('select * from t where id in (1, 2', { collapseInLists: true }),
    ).toBe('select * from t where id in (?, ?')
    expect(
      sanitizeSqlStatement(`select * from t where id in ('a', '${SENTINEL}`, { collapseInLists: true }),
    ).toBeUndefined()
  })

  it('sanitizes large IN (5000), ARRAY (5000), and VALUES (5000) statements in linear time', () => {
    const count = 5000
    const values = Array.from({ length: count }, (_, i) => String(i + 1)).join(', ')
    const inQuery = `select * from "items" where "id" in (${values})`
    const arrayQuery = `select * from "items" where "id" = ANY(ARRAY[${values}])`
    const multiRowValues = Array.from({ length: count }, (_, i) => `(${i + 1}, 'row-${i}')`).join(', ')
    const valuesQuery = `insert into "items" ("id", "name") values ${multiRowValues} returning "id"`
    const expectedDefaultIn = `select * from "items" where "id" in (${Array.from({ length: count }, () => '?').join(', ')})`

    const startIn = performance.now()
    const sanitizedIn = sanitizeSqlStatement(inQuery)
    const elapsedInMs = performance.now() - startIn

    const startArray = performance.now()
    const sanitizedArray = sanitizeSqlStatement(arrayQuery, { collapseLists: true })
    const elapsedArrayMs = performance.now() - startArray

    const startValues = performance.now()
    const sanitizedValues = sanitizeSqlStatement(valuesQuery, { collapseLists: true })
    const elapsedValuesMs = performance.now() - startValues

    expect(sanitizedIn).toBe(expectedDefaultIn)
    expect(sanitizeSqlStatement(inQuery, { collapseLists: true })).toBe('select * from "items" where "id" in (?)')
    expect(sanitizedArray).toBe('select * from "items" where "id" = ANY(ARRAY[?])')
    expect(sanitizedValues).toBe('insert into "items" ("id", "name") values (?, ?), ... returning "id"')
    // Generous CI ceiling to prevent flakiness while catching O(n^2) regressions
    expect(elapsedInMs).toBeLessThan(100)
    expect(elapsedArrayMs).toBeLessThan(100)
    expect(elapsedValuesMs).toBeLessThan(100)
  })

  it('collapses ARRAY literal lists when collapseLists is enabled while preserving placeholders and edge cases', () => {
    const query = `select * from "items" where "id" = ANY(ARRAY[1, 2, 3]) and "tag" = ANY(ARRAY['a', '${SENTINEL}', E'c']) and "other" = ANY($1)`
    expect(sanitizeSqlStatement(query)).toBe(
      'select * from "items" where "id" = ANY(ARRAY[?, ?, ?]) and "tag" = ANY(ARRAY[?, ?, ?]) and "other" = ANY($1)',
    )
    expect(sanitizeSqlStatement(query, { collapseLists: true })).toBe(
      'select * from "items" where "id" = ANY(ARRAY[?]) and "tag" = ANY(ARRAY[?]) and "other" = ANY($1)',
    )
    expect(
      sanitizeSqlStatement("select * from t where id = ANY(ARRAY[1, 2, 3]::int[]) and tags = ARRAY[]::text[]", {
        collapseLists: true,
      }),
    ).toBe('select * from t where id = ANY(ARRAY[?]::int[]) and tags = ARRAY[]::text[]')
    expect(
      sanitizeSqlStatement('select * from t where x = ARRAY[1, col_a, 2] and y = ARRAY(select 1)', {
        collapseLists: true,
      }),
    ).toBe('select * from t where x = ARRAY[?, col_a, ?] and y = ARRAY(select ?)')
    expect(
      sanitizeSqlStatement('select t.array[1, 2], "array"[1, 2], array /* c */ [1, 2] from t', {
        collapseLists: true,
      }),
    ).toBe('select t.array[?, ?], "array"[?, ?], array   [?] from t')
    expect(
      sanitizeSqlStatement('select ARRAY[1, ], ARRAY[1, 2', { collapseLists: true }),
    ).toBe('select ARRAY[?, ], ARRAY[?, ?')
    expect(
      sanitizeSqlStatement(`select ARRAY['a', '${SENTINEL}`, { collapseLists: true }),
    ).toBeUndefined()
  })

  it('collapses multi-row VALUES clauses while preserving single rows, tails, nesting, and fail-closed safety', () => {
    const bulk = `insert into "items" ("id", "name") values (1, '${SENTINEL}'), (2, 'b'), (3, 'c') on conflict ("id") do nothing returning "id"`
    expect(sanitizeSqlStatement(bulk)).toBe(
      'insert into "items" ("id", "name") values (?, ?), (?, ?), (?, ?) on conflict ("id") do nothing returning "id"',
    )
    expect(sanitizeSqlStatement(bulk, { collapseLists: true })).toBe(
      'insert into "items" ("id", "name") values (?, ?), ... on conflict ("id") do nothing returning "id"',
    )
    expect(
      sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'b')", { collapseLists: true }),
    ).toBe('insert into t values (?, ?), ...')
    expect(
      sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'b');", { collapseLists: true }),
    ).toBe('insert into t values (?, ?), ...;')
    expect(
      sanitizeSqlStatement("insert into t values (1, 'a') returning id", { collapseLists: true }),
    ).toBe('insert into t values (?, ?) returning id')
    expect(
      sanitizeSqlStatement(
        `insert into t values (1, coalesce(2, 3), ARRAY['x', 'y'], z in (4, 5)), (6, 'has ) and ( ${SENTINEL}'), (7, now()) returning id`,
        { collapseLists: true },
      ),
    ).toBe('insert into t values (?, coalesce(?, ?), ARRAY[?], z in (?)), ... returning id')
    expect(
      sanitizeSqlStatement("with v(a, b) as (values (1, 'a'), (2, 'b')), u as (select 1) select * from v", {
        collapseLists: true,
      }),
    ).toBe('with v(a, b) as (values (?, ?), ...), u as (select ?) select * from v')
    expect(
      sanitizeSqlStatement('select t.values, "values" (1), (2), values from t', { collapseLists: true }),
    ).toBe('select t.values, "values" (?), (?), values from t')
    expect(
      sanitizeSqlStatement("insert into t values (1, 'a'), foo", { collapseLists: true }),
    ).toBe('insert into t values (?, ?), foo')
    expect(
      sanitizeSqlStatement(`insert into t values (1, '${SENTINEL}'), /* comment */ (2, 'b')`, {
        collapseLists: true,
      }),
    ).toBe('insert into t values (?, ?), ...')
    expect(
      sanitizeSqlStatement(`insert into t values (1, '${SENTINEL}'), -- comment\n(2, 'b')`, {
        collapseLists: true,
      }),
    ).toBe('insert into t values (?, ?), ...')
    expect(
      sanitizeSqlStatement(`insert into t values (1, '${SENTINEL}') /* comment */, (2, 'b')`, {
        collapseLists: true,
      }),
    ).toBe('insert into t values (?, ?), ...')
    expect(
      sanitizeSqlStatement(`insert into t values (1, 'a'), (2, '${SENTINEL}`, { collapseLists: true }),
    ).toBeUndefined()
  })

  it('keeps the deprecated collapseInLists option IN-only and honors explicit collapseLists', () => {
    const query = `select * from t where id = ANY(ARRAY[1, 2]) and id in (3, 4)`
    expect(sanitizeSqlStatement(query, { collapseInLists: true })).toBe(
      'select * from t where id = ANY(ARRAY[?, ?]) and id in (?)',
    )
    expect(sanitizeSqlStatement('values (1), (2)', { collapseInLists: true })).toBe('values (?), (?)')
    expect(sanitizeSqlStatement(query, { collapseLists: false, collapseInLists: true })).toBe(
      'select * from t where id = ANY(ARRAY[?, ?]) and id in (?, ?)',
    )
    expect(sanitizeSqlStatement(query, { collapseLists: true, collapseInLists: false })).toBe(
      'select * from t where id = ANY(ARRAY[?]) and id in (?)',
    )
    expect(sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'b')", { collapseLists: true, collapseInLists: false })).toBe(
      'insert into t values (?, ?), ...',
    )
  })

  it('bounds a 1 MB bulk insert with maxScanBytes without triggering fail-closed redaction', () => {
    const row = `(12345, '${SENTINEL}-payload-value-0123456789abcdef')`
    const rowCount = Math.ceil((1024 * 1024) / (row.length + 2))
    const bulkInsert = `insert into "events" ("seq", "payload") values ${Array.from({ length: rowCount }, () => row).join(', ')} returning "id"`
    expect(Buffer.byteLength(bulkInsert, 'utf8')).toBeGreaterThan(1024 * 1024)

    const startUncollapsed = performance.now()
    const boundedUncollapsed = sanitizeSqlStatement(bulkInsert, { maxScanBytes: 65536 })
    const elapsedUncollapsedMs = performance.now() - startUncollapsed

    expect(boundedUncollapsed).toBeDefined()
    expect(boundedUncollapsed).not.toBe('[redacted]')
    expect(boundedUncollapsed).not.toContain(SENTINEL)
    expect(boundedUncollapsed!.endsWith(TRUNCATED_SQL_MARKER)).toBe(true)
    expect(Buffer.byteLength(boundedUncollapsed!, 'utf8')).toBeLessThanOrEqual(65536 + TRUNCATED_SQL_MARKER.length)
    expect(elapsedUncollapsedMs).toBeLessThan(100)

    const startCollapsed = performance.now()
    const boundedCollapsed = sanitizeSqlStatement(bulkInsert, { collapseLists: true, maxScanBytes: 65536 })
    const elapsedCollapsedMs = performance.now() - startCollapsed

    expect(boundedCollapsed).toBe(`insert into "events" ("seq", "payload") values (?, ?), ...${TRUNCATED_SQL_MARKER}`)
    expect(elapsedCollapsedMs).toBeLessThan(100)
  })

  it('bounds a 1 MB single string literal in O(maxScanBytes) time without leaking literal content', () => {
    const hugeLiteral = `select '${SENTINEL}-${'a'.repeat(1024 * 1024)}' from t`
    expect(Buffer.byteLength(hugeLiteral, 'utf8')).toBeGreaterThan(1024 * 1024)

    const start = performance.now()
    const sanitized = sanitizeSqlStatement(hugeLiteral, { maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES })
    const elapsedMs = performance.now() - start

    expect(sanitized).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitized).not.toContain(SENTINEL)
    expect(elapsedMs).toBeLessThan(100)
  })

  it('cuts before a token straddling maxScanBytes and preserves fail-closed behavior before the limit', () => {
    // String literal straddling limit: cut happens before the literal
    expect(sanitizeSqlStatement(`select '${SENTINEL}-long-value' from t`, { maxScanBytes: 15 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    // E-string, U& string, dollar-quoted string, quoted identifier, block/line comments straddling limit
    expect(sanitizeSqlStatement(`select E'${SENTINEL}\\'x' from t`, { maxScanBytes: 15 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select U&'${SENTINEL}' UESCAPE '!' from t`, { maxScanBytes: 15 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement("select U&'d!0061t' UESCAPE '!' from t", { maxScanBytes: 18 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    // UESCAPE'!' (no space before opening quote) and \f whitespace truncation boundaries
    const compactUescape = "select U&'d!0061t' UESCAPE'!' from t"
    expect(sanitizeSqlStatement(compactUescape, { maxScanBytes: 18 })).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement(compactUescape, { maxScanBytes: 22 })).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement(compactUescape, { maxScanBytes: 26 })).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement(compactUescape, { maxScanBytes: 28 })).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement(compactUescape, { maxScanBytes: 29 })).toBe(`select ?${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement("select U&'d!0061t'\fUESCAPE\f'!' from t", { maxScanBytes: 24 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select $long_tag$${SENTINEL}$long_tag$ from t`, { maxScanBytes: 12 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select "very_long_column_name" from t`, { maxScanBytes: 15 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select 1 /* ${SENTINEL} */ from t`, { maxScanBytes: 15 })).toBe(
      `select ?${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select 1 -- ${SENTINEL}\nfrom t`, { maxScanBytes: 15 })).toBe(
      `select ?${TRUNCATED_SQL_MARKER}`,
    )
    // Keyword / identifier / placeholder / number straddling limit
    expect(sanitizeSqlStatement('select foobar from t', { maxScanBytes: 10 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement('select $12345 from t', { maxScanBytes: 10 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement('select 123456789 from t', { maxScanBytes: 10 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    // Multi-byte UTF-8 boundary (each emoji is 4 UTF-8 bytes)
    expect(sanitizeSqlStatement(`select '🔐🔐🔐${SENTINEL}' from t`, { maxScanBytes: 14 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    // Exact byte length does not truncate
    const exact = 'select 1 from t'
    expect(sanitizeSqlStatement(exact, { maxScanBytes: Buffer.byteLength(exact, 'utf8') })).toBe('select ? from t')
    // Zero limit edge case
    expect(sanitizeSqlStatement('', { maxScanBytes: 0 })).toBe('')
    expect(sanitizeSqlStatement('select 1', { maxScanBytes: 0 })).toBe('/* truncated */')
    // Genuine unterminated literal before maxScanBytes still fails closed
    expect(sanitizeSqlStatement(`select '${SENTINEL}`, { maxScanBytes: 65536 })).toBeUndefined()
    expect(sanitizeSqlStatement(`select 1 /* ${SENTINEL}`, { maxScanBytes: 65536 })).toBeUndefined()
  })

  it('collapses truncated >64 KB IN and ARRAY lists and covers boundary regression cases', () => {
    const uuidItem = `'c68d875e-b431-48c4-85ef-a8ce6d1c5540'`
    const itemCount = Math.ceil((80 * 1024) / (uuidItem.length + 2))
    const listBody = Array.from({ length: itemCount }, () => uuidItem).join(', ')
    const largeIn = `select * from "items" where "id" in (${listBody})`
    const largeArray = `select * from "items" where "id" = ANY(ARRAY[${listBody}])`

    expect(sanitizeSqlStatement(largeIn, { collapseLists: true, maxScanBytes: 65536 })).toBe(
      `select * from "items" where "id" in (?, ...${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(largeArray, { collapseLists: true, maxScanBytes: 65536 })).toBe(
      `select * from "items" where "id" = ANY(ARRAY[?, ...${TRUNCATED_SQL_MARKER}`,
    )
    // Single literal before straddling literal in a truncated IN list emits one placeholder without dangling comma
    expect(sanitizeSqlStatement(`select * from t where id in (1, '${SENTINEL}-very-long')`, { collapseLists: true, maxScanBytes: 40 })).toBe(
      `select * from t where id in (?${TRUNCATED_SQL_MARKER}`,
    )

    // Escaped quotes straddling maxScanBytes
    expect(sanitizeSqlStatement("select 'abc''def' from t", { maxScanBytes: 12 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement('select "abc""def" from t', { maxScanBytes: 12 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )

    // Multi-byte / surrogate-pair boundary in identifiers and dollar tags
    expect(sanitizeSqlStatement('select 🔐abc from t', { maxScanBytes: 10 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )
    expect(sanitizeSqlStatement(`select $🔐$${SENTINEL}$🔐$ from t`, { maxScanBytes: 12 })).toBe(
      `select${TRUNCATED_SQL_MARKER}`,
    )

    // Non-literal IN (...) inside first VALUES row preserves parenthesis depth balance
    expect(
      sanitizeSqlStatement("insert into t values (1, x in (select 1)), (2, 'b')", { collapseLists: true }),
    ).toBe('insert into t values (?, x in (select ?)), ...')
    expect(
      sanitizeSqlStatement("insert into t values (1, x in (1, col_a)), (2, 'b')", { collapseLists: true }),
    ).toBe('insert into t values (?, x in (?, col_a)), ...')

    // Unterminated non-single-quote constructs inside skipped VALUES rows still fail closed
    expect(sanitizeSqlStatement(`insert into t values (1, 'a'), (2, /* ${SENTINEL}`, { collapseLists: true })).toBeUndefined()
    expect(sanitizeSqlStatement(`insert into t values (1, 'a'), (2, $$${SENTINEL}`, { collapseLists: true })).toBeUndefined()
    expect(sanitizeSqlStatement(`insert into t values (1, 'a'), (2, "unterminated`, { collapseLists: true })).toBeUndefined()
    expect(sanitizeSqlStatement(`insert into t values (1, 'a'), (2, E'${SENTINEL}\\'`, { collapseLists: true })).toBeUndefined()

    // VALUES truncation immediately after row 1's trailing comma omits the stray comma
    expect(
      sanitizeSqlStatement("insert into t values (1, 'a'), (2, 'b')", { collapseLists: true, maxScanBytes: 30 }),
    ).toBe(`insert into t values (?, ?)${TRUNCATED_SQL_MARKER}`)

    // Non-finite, negative, and fractional maxScanBytes plus dot-qualified keywords
    expect(sanitizeSqlStatement('select 1 from t', { maxScanBytes: Number.NaN })).toBe('select ? from t')
    expect(sanitizeSqlStatement('select 1 from t', { maxScanBytes: Number.POSITIVE_INFINITY })).toBe('select ? from t')
    expect(sanitizeSqlStatement('select 1 from t', { maxScanBytes: Number.NEGATIVE_INFINITY })).toBe('select ? from t')
    expect(sanitizeSqlStatement('select 1 from t', { maxScanBytes: -5 })).toBe('/* truncated */')
    expect(sanitizeSqlStatement('select foobar from t', { maxScanBytes: 10.9 })).toBe(`select${TRUNCATED_SQL_MARKER}`)
    expect(sanitizeSqlStatement('select t.in(1, 2), t.values(1), (2) from t', { collapseLists: true })).toBe(
      'select t.in(?, ?), t.values(?), (?) from t',
    )
  })

  it('collapses $N placeholder and mixed lists in IN and ARRAY when list collapsing is enabled', () => {
    const three = 'select * from t where id in ($1, $2, $3)'
    const two = 'select * from t where id in ($1, $2)'
    const one = 'select * from t where id in ($1)'

    // Default (collapsing off) keeps placeholders verbatim
    expect(sanitizeSqlStatement(three)).toBe(three)
    expect(sanitizeSqlStatement('select * from t where id = ANY(ARRAY[$1, $2])')).toBe(
      'select * from t where id = ANY(ARRAY[$1, $2])',
    )

    // collapseLists collapses IN and ARRAY placeholder lists to one shape regardless of length
    expect(sanitizeSqlStatement(three, { collapseLists: true })).toBe('select * from t where id in (?)')
    expect(sanitizeSqlStatement(two, { collapseLists: true })).toBe('select * from t where id in (?)')
    expect(sanitizeSqlStatement(one, { collapseLists: true })).toBe('select * from t where id in (?)')
    expect(sanitizeSqlStatement('select * from t where id not in ($1, $2)', { collapseLists: true })).toBe(
      'select * from t where id not in (?)',
    )
    expect(
      sanitizeSqlStatement('select * from t where id = ANY(ARRAY[$1, $2, $3])', { collapseLists: true }),
    ).toBe('select * from t where id = ANY(ARRAY[?])')
    expect(
      sanitizeSqlStatement('select * from t where id = ANY(ARRAY[$1, $2]::uuid[])', { collapseLists: true }),
    ).toBe('select * from t where id = ANY(ARRAY[?]::uuid[])')

    // Mixed literal + placeholder lists collapse the same way as pure lists
    expect(
      sanitizeSqlStatement(`select * from t where id in ($1, 2, '${SENTINEL}')`, { collapseLists: true }),
    ).toBe('select * from t where id in (?)')
    expect(
      sanitizeSqlStatement(`select * from t where id = ANY(ARRAY['${SENTINEL}', $1, true])`, { collapseLists: true }),
    ).toBe('select * from t where id = ANY(ARRAY[?])')

    // Lone $1 outside a list and = ANY($1) stay unchanged
    expect(
      sanitizeSqlStatement('select * from t where id = $1 and other = ANY($2)', { collapseLists: true }),
    ).toBe('select * from t where id = $1 and other = ANY($2)')
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $2) and tenant_id = $3', { collapseLists: true }),
    ).toBe('select * from t where id in (?) and tenant_id = $2')

    // Deprecated collapseInLists remains IN-only for placeholder lists too
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $2) and tag = ANY(ARRAY[$3, $4])', {
        collapseInLists: true,
      }),
    ).toBe('select * from t where id in (?) and tag = ANY(ARRAY[$2, $3])')

    // Non-collapsing / malformed placeholder lists preserve $N tokens while still redacting literals and failing closed
    expect(
      sanitizeSqlStatement(`select * from t where id in ($1, '${SENTINEL}', col_a, $2)`, { collapseLists: true }),
    ).toBe('select * from t where id in ($1, ?, col_a, $2)')
    expect(
      sanitizeSqlStatement('select * from t where id in ($1::uuid, $2::uuid)', { collapseLists: true }),
    ).toBe('select * from t where id in ($1::uuid, $2::uuid)')
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, )', { collapseLists: true }),
    ).toBe('select * from t where id in ($1, )')
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $2', { collapseLists: true }),
    ).toBe('select * from t where id in ($1, $2')
    expect(
      sanitizeSqlStatement(`select * from t where id in ($1, $2, '${SENTINEL}`, { collapseLists: true }),
    ).toBeUndefined()

    // Parameterized IN inside first VALUES row preserves parenthesis depth balance
    expect(
      sanitizeSqlStatement('insert into t values ($1, x in ($2, $3)), ($4, x in ($5, $6))', { collapseLists: true }),
    ).toBe('insert into t values ($1, x in (?)), ...')

    // Placeholder list split by maxScanBytes truncation collapses cleanly without dangling commas
    const manyPlaceholders = Array.from({ length: 500 }, (_, index) => `$${index + 1}`).join(', ')
    expect(
      sanitizeSqlStatement(`select * from "items" where "id" in (${manyPlaceholders})`, {
        collapseLists: true,
        maxScanBytes: 64,
      }),
    ).toBe(`select * from "items" where "id" in (?, ...${TRUNCATED_SQL_MARKER}`)
    expect(
      sanitizeSqlStatement(`select * from "items" where "id" = ANY(ARRAY[${manyPlaceholders}])`, {
        collapseLists: true,
        maxScanBytes: 72,
      }),
    ).toBe(`select * from "items" where "id" = ANY(ARRAY[?, ...${TRUNCATED_SQL_MARKER}`)
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $123456789)', {
        collapseLists: true,
        maxScanBytes: 36,
      }),
    ).toBe(`select * from t where id in (?${TRUNCATED_SQL_MARKER}`)
  })

  it('does not shift trailing placeholders twice for reused bind indices', () => {
    const options = { collapseLists: true }
    expect(
      sanitizeSqlStatement('select * from t where a in ($1, $2, $3) and b in ($1, $2, $3) and c = $4', options),
    ).toBe('select * from t where a in (?) and b in (?) and c = $2')
    expect(
      sanitizeSqlStatement('select * from t where a in ($1, $3) and b = $2 and c = $4', options),
    ).toBe('select * from t where a in (?) and b = $2 and c = $4')
  })

  it('renumbers placeholders after a collapsed $N list so trailing parameters do not depend on list length', () => {
    const options = { collapseLists: true }
    const translations = (count: number) => {
      const ids = Array.from({ length: count }, (_, index) => `$${index + 2}`).join(', ')
      return `select * from "entity_translations" where "entity_type" = $1 and "entity_id" in (${ids}) and tenant_id is not distinct from $${count + 2} and organization_id is not distinct from $${count + 3}`
    }
    const expected =
      'select * from "entity_translations" where "entity_type" = $1 and "entity_id" in (?) and tenant_id is not distinct from $3 and organization_id is not distinct from $4'
    expect(sanitizeSqlStatement(translations(1), options)).toBe(expected)
    expect(sanitizeSqlStatement(translations(6), options)).toBe(expected)
    expect(sanitizeSqlStatement(translations(11), options)).toBe(expected)

    // Placeholders at or below the list's max keep their number, including a repeated $1 after the list
    expect(
      sanitizeSqlStatement('select * from t where a = $1 and id in ($2, $3, $4) and b = $1 and c = $3 and d = $5', options),
    ).toBe('select * from t where a = $1 and id in (?) and b = $1 and c = $3 and d = $3')

    // Several lists accumulate their shifts
    const twoLists = (first: number, second: number) => {
      const firstIds = Array.from({ length: first }, (_, index) => `$${index + 1}`).join(', ')
      const secondIds = Array.from({ length: second }, (_, index) => `$${first + index + 2}`).join(', ')
      return `select * from t where a in (${firstIds}) and b = $${first + 1} and c = ANY(ARRAY[${secondIds}]) and d = $${first + second + 2}`
    }
    const twoListsExpected = 'select * from t where a in (?) and b = $2 and c = ANY(ARRAY[?]) and d = $4'
    expect(sanitizeSqlStatement(twoLists(2, 2), options)).toBe(twoListsExpected)
    expect(sanitizeSqlStatement(twoLists(5, 1), options)).toBe(twoListsExpected)
    expect(sanitizeSqlStatement(twoLists(1, 7), options)).toBe(twoListsExpected)

    // Mixed lists shift by the span of their placeholders only
    expect(
      sanitizeSqlStatement(`select * from t where id in ($1, 'x', $2, 3, $3) and tenant_id = $4`, options),
    ).toBe('select * from t where id in (?) and tenant_id = $2')
    expect(
      sanitizeSqlStatement(`select * from t where id in ($1, 'x', 3) and tenant_id = $2`, options),
    ).toBe('select * from t where id in (?) and tenant_id = $2')

    // A later non-collapsing list keeps its shape but its placeholders are renumbered too
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $2, $3) and x in ($4, col_a, $5)', options),
    ).toBe('select * from t where id in (?) and x in ($2, col_a, $3)')

    // Nothing is renumbered when no list collapsed
    expect(
      sanitizeSqlStatement('select * from t where id in ($1::uuid, $2::uuid) and tenant_id = $3', options),
    ).toBe('select * from t where id in ($1::uuid, $2::uuid) and tenant_id = $3')
    expect(
      sanitizeSqlStatement('select * from t where id in ($1, $2) and tenant_id = $3'),
    ).toBe('select * from t where id in ($1, $2) and tenant_id = $3')
  })
})

describe('PG_INSTRUMENTATION_OPTIONS.requestHook', () => {
  function runHook(text: unknown, recording = true) {
    const attributes: Record<string, unknown> = {}
    const span = {
      isRecording: () => recording,
      setAttribute: (key: string, value: unknown) => { attributes[key] = value },
    }
    const hook = PG_INSTRUMENTATION_OPTIONS.requestHook as (span: unknown, info: unknown) => void
    hook(span, { connection: {}, query: { text } })
    return attributes
  }

  it('overwrites every statement attribute key with the sanitized text', () => {
    const attributes = runHook(`select * from "users" where "id" = '${SENTINEL}'`)
    for (const key of PG_STATEMENT_ATTRIBUTE_KEYS) {
      expect(attributes[key]).toBe('select * from "users" where "id" = ?')
    }
  })

  it('writes a fixed marker when the text cannot be tokenized', () => {
    const attributes = runHook(`select '${SENTINEL}`)
    expect(JSON.stringify(attributes)).not.toContain(SENTINEL)
    expect(attributes['db.query.text']).toBe('[redacted]')
  })

  it('leaves the span alone when there is no statement text', () => {
    expect(runHook(undefined)).toEqual({})
  })

  it('skips sanitizing spans the sampler did not record', () => {
    expect(runHook(`select * from "users" where "id" = '${SENTINEL}'`, false)).toEqual({})
  })

  it('collapses IN, ARRAY, and multi-row VALUES statements through requestHook', () => {
    const insertQuery = `insert into "items" ("id", "tag") values (1, '${SENTINEL}'), (2, 'b') returning "id"`
    const insertAttributes = runHook(insertQuery)
    expect(insertAttributes['db.query.text']).toBe(
      'insert into "items" ("id", "tag") values (?, ?), ... returning "id"',
    )
    expect(insertAttributes['db.statement']).toBe(insertAttributes['db.query.text'])

    const selectQuery = `select * from "items" where "id" in (1, 2, 3) and "tag" = ANY(ARRAY['a', '${SENTINEL}'])`
    const selectAttributes = runHook(selectQuery)
    expect(selectAttributes['db.query.text']).toBe(
      'select * from "items" where "id" in (?) and "tag" = ANY(ARRAY[?])',
    )
    expect(selectAttributes['db.statement']).toBe(selectAttributes['db.query.text'])

    const parameterizedQuery = 'select * from "items" where "id" in ($1, $2, $3) and "tag" = ANY(ARRAY[$4, $5]) and "tenant_id" = $6'
    const parameterizedAttributes = runHook(parameterizedQuery)
    expect(parameterizedAttributes['db.query.text']).toBe(
      'select * from "items" where "id" in (?) and "tag" = ANY(ARRAY[?]) and "tenant_id" = $3',
    )
    expect(parameterizedAttributes['db.statement']).toBe(parameterizedAttributes['db.query.text'])
  })

  it('bounds oversized statements at PG_STATEMENT_MAX_SCAN_BYTES without redacting', () => {
    const clause = ` and "c" = '${SENTINEL}-0123456789'`
    const repeats = Math.ceil((PG_STATEMENT_MAX_SCAN_BYTES + 4096) / clause.length)
    const query = `select * from "items" where "id" = 1${clause.repeat(repeats)}`
    const attributes = runHook(query)
    for (const key of PG_STATEMENT_ATTRIBUTE_KEYS) {
      const value = attributes[key]
      expect(typeof value).toBe('string')
      expect(value).not.toBe('[redacted]')
      expect(value).not.toContain(SENTINEL)
      expect((value as string).endsWith(TRUNCATED_SQL_MARKER)).toBe(true)
    }
  })
})
