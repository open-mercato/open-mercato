import { PostgreSqlPlatform } from '@mikro-orm/postgresql'
import { sanitizeSqlStatement } from '../provider/sanitize-sql'
import { PG_INSTRUMENTATION_OPTIONS, PG_STATEMENT_ATTRIBUTE_KEYS } from '../provider/otlp-provider'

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
    expect(sanitizeSqlStatement(`select u&'abc' uescape '#'`)).toBe('select ?')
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

  it('sanitizes large IN (5000) statements in linear time', () => {
    const count = 5000
    const values = Array.from({ length: count }, (_, i) => String(i + 1)).join(', ')
    const query = `select * from "items" where "id" in (${values})`
    const expectedDefault = `select * from "items" where "id" in (${Array.from({ length: count }, () => '?').join(', ')})`

    const start = performance.now()
    const sanitized = sanitizeSqlStatement(query)
    const elapsedMs = performance.now() - start

    expect(sanitized).toBe(expectedDefault)
    expect(sanitizeSqlStatement(query, { collapseInLists: true })).toBe('select * from "items" where "id" in (?)')
    // Generous CI ceiling to prevent flakiness while catching O(n^2) regressions
    expect(elapsedMs).toBeLessThan(100)
  })
})

describe('PG_INSTRUMENTATION_OPTIONS.requestHook', () => {
  function runHook(text: unknown) {
    const attributes: Record<string, unknown> = {}
    const span = { setAttribute: (key: string, value: unknown) => { attributes[key] = value } }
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

  it('sanitizes list and multi-row statements through requestHook', () => {
    const query = `insert into "items" ("id", "tag") values (1, '${SENTINEL}'), (2, 'b') returning "id"`
    const attributes = runHook(query)
    expect(attributes['db.query.text']).toBe(
      'insert into "items" ("id", "tag") values (?, ?), (?, ?) returning "id"',
    )
    expect(attributes['db.statement']).toBe(attributes['db.query.text'])
  })
})
