import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import {
  checkFormula,
  datasetIdentifierResolver,
  evaluateFormula,
  FormulaError,
  formulaIdentifiers,
  parseFormula,
  validateFormula,
  type IdentifierResolver,
} from '../lib/formula'
import { compileBucketSql, compileFormulaSql } from '../lib/sql/formula-sql'

const db = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const dataset: Dataset = {
  id: 'sales.orders',
  entityId: 'sales:sales_order',
  labelKey: 'x',
  fields: [
    { key: 'grand_total', kind: 'money' },
    { key: 'discount_total', kind: 'money' },
    { key: 'placed_at', kind: 'datetime' },
    { key: 'status', kind: 'text' },
    { key: 'is_paid', kind: 'boolean' },
    { key: 'notes', kind: 'text', encrypted: true },
    { key: 'meta', kind: 'json' },
  ],
  joins: [{ id: 'customer', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one' }],
} as unknown as Dataset

const customers = { id: 'customers.entities', fields: [{ key: 'display_name', kind: 'text' }, { key: 'email', kind: 'text', encrypted: true }] } as unknown as Dataset

const resolve = datasetIdentifierResolver(dataset, { 'customers.entities': customers })

function reasonOf(run: () => unknown): string | null {
  try {
    run()
    return null
  } catch (err) {
    if (err instanceof FormulaError) return err.reason
    throw err
  }
}

describe('parseFormula + checkFormula', () => {
  test('arithmetic precedence and parentheses', () => {
    const ast = parseFormula('grand_total - discount_total * 2')
    expect(ast).toMatchObject({ type: 'arith', op: '-', right: { type: 'arith', op: '*' } })
    expect(parseFormula('(1 + 2) * 3')).toMatchObject({ type: 'arith', op: '*', left: { type: 'arith', op: '+' } })
  })

  test('type-checks the whitelisted functions', () => {
    expect(checkFormula(parseFormula("IF(status = 'open', grand_total, 0)"), resolve)).toBe('number')
    expect(checkFormula(parseFormula('ROUND(grand_total / 3, 2)'), resolve)).toBe('number')
    expect(checkFormula(parseFormula("COALESCE(customer.display_name, 'n/a')"), resolve)).toBe('text')
    expect(checkFormula(parseFormula('DATE_DIFF(day, placed_at, TODAY())'), resolve)).toBe('number')
    expect(checkFormula(parseFormula("DATE_DIFF('month', placed_at, TODAY()) > 3 AND NOT is_paid"), resolve)).toBe('boolean')
  })

  test('identifiers ignore the DATE_DIFF unit word', () => {
    expect(Array.from(formulaIdentifiers(parseFormula('DATE_DIFF(day, placed_at, TODAY()) + grand_total')))).toEqual(['placed_at', 'grand_total'])
  })

  test.each([
    ['', 'empty'],
    ['1 +', 'syntax'],
    ['grand_total; DROP TABLE x', 'syntax'],
    ["'abc", 'syntax'],
    ['SLEEP(10)', 'unknown_function'],
    ['pg_sleep(1)', 'unknown_function'],
    ['nope + 1', 'unknown_identifier'],
    ["grand_total + 'x'", 'type_mismatch'],
    ['ROUND(1, 2, 3)', 'arity'],
    ['ROUND(grand_total, 99)', 'type_mismatch'],
    ['DATE_DIFF(century, placed_at, placed_at)', 'type_mismatch'],
    ['is_paid < true', 'type_mismatch'],
    ['notes', 'not_allowed'],
    ['customer.email', 'not_allowed'],
    ['meta', 'unknown_identifier'],
  ])('rejects %p (%s)', (expr, reason) => {
    expect(reasonOf(() => checkFormula(parseFormula(expr), resolve))).toBe(reason)
  })

  test('limits length, depth and size', () => {
    expect(reasonOf(() => parseFormula('1+'.repeat(600) + '1'))).toBe('too_long')
    expect(reasonOf(() => parseFormula('('.repeat(30) + '1' + ')'.repeat(30)))).toBe('too_complex')
  })

  test('TODAY is not allowed in summary scope', () => {
    const summary: IdentifierResolver = (name) => (name === 'sum_total' ? 'number' : null)
    expect(reasonOf(() => checkFormula(parseFormula('TODAY()'), summary, { scope: 'summary' }))).toBe('not_allowed')
    expect(checkFormula(parseFormula('sum_total / 2'), summary, { scope: 'summary' })).toBe('number')
  })

  test('validateFormula enforces the declared kind', () => {
    expect(validateFormula('grand_total * 2', 'money', resolve).type).toBe('number')
    expect(reasonOf(() => validateFormula('status', 'number', resolve))).toBe('type_mismatch')
  })

  test('fuzzed garbage never escapes as anything but a FormulaError', () => {
    const alphabet = ['(', ')', ',', "'", '"', '+', '-', '*', '/', '<', '>', '=', '!', ';', '--', 'IF', 'grand_total', '1', '.', ' ', 'AND', 'NOT', '\\']
    let seed = 7
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed
    }
    for (let round = 0; round < 500; round += 1) {
      const length = (next() % 12) + 1
      let expr = ''
      for (let index = 0; index < length; index += 1) expr += alphabet[next() % alphabet.length]
      try {
        checkFormula(parseFormula(expr), resolve)
      } catch (err) {
        expect(err).toBeInstanceOf(FormulaError)
      }
    }
  })
})

describe('evaluateFormula', () => {
  test('division by zero and nulls yield null', () => {
    expect(evaluateFormula(parseFormula('a / b'), { a: 10, b: 0 })).toBeNull()
    expect(evaluateFormula(parseFormula('a / b'), { a: 10, b: null })).toBeNull()
    expect(evaluateFormula(parseFormula('a / b'), { a: '10', b: '4' })).toBe(2.5)
  })

  test('functions and logic', () => {
    expect(evaluateFormula(parseFormula('ROUND(a / 3, 2)'), { a: 10 })).toBe(3.33)
    expect(evaluateFormula(parseFormula('IF(a > 5, 1, 2)'), { a: 10 })).toBe(1)
    expect(evaluateFormula(parseFormula('COALESCE(a, b, 3)'), { a: null, b: null })).toBe(3)
    expect(evaluateFormula(parseFormula('ABS(-a)'), { a: 4 })).toBe(4)
    expect(evaluateFormula(parseFormula('a > 1 AND b'), { a: 0, b: null })).toBe(false)
    expect(evaluateFormula(parseFormula('NOT a'), { a: true })).toBe(false)
  })

  test('DATE_DIFF in days', () => {
    expect(evaluateFormula(parseFormula('DATE_DIFF(day, a, b)'), { a: '2026-01-01T00:00:00Z', b: '2026-01-11T00:00:00Z' })).toBe(10)
  })
})

describe('compileFormulaSql', () => {
  const columns: Record<string, { sql: ReturnType<typeof sql>; type: 'number' | 'text' | 'date' | 'boolean' }> = {
    grand_total: { sql: sql`b.grand_total`, type: 'number' },
    status: { sql: sql`b.status`, type: 'text' },
    placed_at: { sql: sql`b.placed_at`, type: 'date' },
  }
  const compile = (expr: string) =>
    sql`select ${compileFormulaSql(parseFormula(expr), (name) => columns[name], 'Europe/Warsaw')}`.compile(db)

  test('literals are bound parameters with explicit casts; division guards zero', () => {
    const out = compile("IF(status = 'x''); drop table y; --', grand_total / 0, 1)")
    expect(out.sql).toBe(
      'select (case when (((b.status) = ($1::text))) then ((b.grand_total)::numeric / nullif(($2::numeric)::numeric, 0)) else $3::numeric end)',
    )
    expect(out.parameters).toEqual(["x'); drop table y; --", 0, 1])
    expect(out.sql).not.toContain('drop')
  })

  test('TODAY binds the timezone; DATE_DIFF uses a fixed unit expression', () => {
    const out = compile('DATE_DIFF(day, placed_at, TODAY())')
    expect(out.sql).toBe('select trunc(extract(epoch from (((now() at time zone $1)::date)::timestamp - (b.placed_at)::timestamp)) / 86400)')
    expect(out.parameters).toEqual(['Europe/Warsaw'])
  })
})

describe('compileBucketSql', () => {
  test('ranges become ordered <= branches with bound labels', () => {
    const out = sql`select ${compileBucketSql(
      { alias: 'size', field: 'grand_total', kind: 'ranges', ranges: [{ label: 'Small', upTo: 100 }, { label: 'Big', upTo: 1000 }], otherLabel: 'Huge' },
      sql`b.grand_total`,
      sql`b.grand_total::numeric`,
    )}`.compile(db)
    expect(out.sql).toBe('select (case when (b.grand_total::numeric) <= $1::numeric then $2::text when (b.grand_total::numeric) <= $3::numeric then $4::text else $5::text end)')
    expect(out.parameters).toEqual([100, 'Small', 1000, 'Big', 'Huge'])
  })

  test('value groups compare as text; no groups means the other label', () => {
    const out = sql`select ${compileBucketSql(
      { alias: 'grp', field: 'status', kind: 'values', groups: [{ label: 'Open', values: ['new', 'open'] }] },
      sql`b.status`,
      sql`b.status`,
    )}`.compile(db)
    expect(out.sql).toBe('select (case when (b.status)::text in ($1, $2) then $3::text else null::text end)')
    expect(out.parameters).toEqual(['new', 'open', 'Open'])
    expect(sql`select ${compileBucketSql({ alias: 'g', field: 'status', kind: 'values', groups: [] }, sql`x`, sql`x`)}`.compile(db).sql).toBe('select null::text')
  })
})
