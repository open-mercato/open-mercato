import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type RawBuilder, type SqlBool } from 'kysely'
import {
  InvalidAccessIdentifierError,
  compileRowAccessDecisionSql,
  compileRowAccessTermSql,
  compileRowAccessTermsFilter,
  compileRowAccessTermsSql,
  narrowRowAccessDecision,
  rowAccessTermHasExists,
} from '../terms'
import type { RowAccessTerm } from '../types'

const database = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })

function render(builder: RawBuilder<SqlBool>) {
  const compiled = builder.compile(database)
  return { sql: compiled.sql, params: compiled.parameters }
}

describe('compileRowAccessTermSql', () => {
  test('eq binds the value', () => {
    expect(render(compileRowAccessTermSql({ op: 'eq', column: 'owner_user_id', value: 'u-1' }, { alias: 'deals' })))
      .toEqual({ sql: '"deals"."owner_user_id" = $1', params: ['u-1'] })
  })

  test('in binds every value and empty in matches nothing', () => {
    expect(render(compileRowAccessTermSql({ op: 'in', column: 'team_id', values: ['t1', 't2'] }, { alias: 'deals' })))
      .toEqual({ sql: '"deals"."team_id" in ($1, $2)', params: ['t1', 't2'] })
    expect(render(compileRowAccessTermSql({ op: 'in', column: 'team_id', values: [] }, { alias: 'deals' })))
      .toEqual({ sql: 'false', params: [] })
  })

  test('isNull and negated isNull', () => {
    expect(render(compileRowAccessTermSql({ op: 'isNull', column: 'team_id' }, { alias: 'd' })).sql)
      .toBe('"d"."team_id" is null')
    expect(render(compileRowAccessTermSql({ op: 'isNull', column: 'team_id', negate: true }, { alias: 'd' })).sql)
      .toBe('"d"."team_id" is not null')
  })

  test('and / or combine and handle empty lists', () => {
    const term: RowAccessTerm = {
      op: 'and',
      terms: [
        { op: 'eq', column: 'tenant_id', value: 'ten' },
        { op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: 'u' }, { op: 'isNull', column: 'team_id' }] },
      ],
    }
    expect(render(compileRowAccessTermSql(term, { alias: 'd' }))).toEqual({
      sql: '("d"."tenant_id" = $1 and ("d"."owner_user_id" = $2 or "d"."team_id" is null))',
      params: ['ten', 'u'],
    })
    expect(render(compileRowAccessTermSql({ op: 'and', terms: [] }, { alias: 'd' })).sql).toBe('true')
    expect(render(compileRowAccessTermSql({ op: 'or', terms: [] }, { alias: 'd' })).sql).toBe('false')
  })

  test('nested exists correlates each level with its parent', () => {
    const term: RowAccessTerm = {
      op: 'exists',
      table: 'deal_shares',
      joinColumn: 'deal_id',
      where: [
        { op: 'eq', column: 'user_id', value: 'u-1' },
        {
          op: 'exists',
          table: 'public.teams',
          joinColumn: 'id',
          parentColumn: 'team_id',
          where: [{ op: 'eq', column: 'is_active', value: true }],
        },
      ],
    }
    expect(render(compileRowAccessTermSql(term, { alias: 'deals' }))).toEqual({
      sql: 'exists (select 1 from "deal_shares" as "__ra_0" where "__ra_0"."deal_id" = "deals"."id" and "__ra_0"."user_id" = $1 and exists (select 1 from "public"."teams" as "__ra_1" where "__ra_1"."id" = "__ra_0"."team_id" and "__ra_1"."is_active" = $2))',
      params: ['u-1', true],
    })
  })

  test('decision terms are AND-ed; an empty list, deny and false match nothing; unrestricted is null', () => {
    expect(render(compileRowAccessTermsSql([
      { op: 'eq', column: 'a', value: 1 },
      { op: 'eq', column: 'b', value: 2 },
    ], { alias: 't' }))).toEqual({ sql: '("t"."a" = $1 and "t"."b" = $2)', params: [1, 2] })
    expect(render(compileRowAccessTermsSql([], { alias: 't' })).sql).toBe('false')
    expect(compileRowAccessDecisionSql({ kind: 'unrestricted' }, { alias: 't' })).toBeNull()
    const denied = compileRowAccessDecisionSql({ kind: 'deny', reason: 'x' }, { alias: 't' })
    expect(denied && render(denied).sql).toBe('false')
  })

  test.each([
    ['column', { op: 'eq', column: 'a"; drop table users; --', value: 1 } as RowAccessTerm, 't'],
    ['column with dot', { op: 'eq', column: 'other.id', value: 1 } as RowAccessTerm, 't'],
    ['table', { op: 'exists', table: 'x; drop', joinColumn: 'id', where: [] } as RowAccessTerm, 't'],
    ['three-part table', { op: 'exists', table: 'a.b.c', joinColumn: 'id', where: [] } as RowAccessTerm, 't'],
    ['join column', { op: 'exists', table: 'x', joinColumn: 'id) or (1=1', where: [] } as RowAccessTerm, 't'],
    ['alias', { op: 'eq', column: 'a', value: 1 } as RowAccessTerm, 't"x'],
    ['empty in column', { op: 'in', column: '1bad', values: [] } as RowAccessTerm, 't'],
  ])('rejects an unsafe %s identifier', (_label, term, alias) => {
    expect(() => compileRowAccessTermSql(term, { alias })).toThrow(InvalidAccessIdentifierError)
  })

  test('values are always bound, never inlined', () => {
    const rendered = render(compileRowAccessTermSql({ op: 'eq', column: 'name', value: "x' or '1'='1" }, { alias: 't' }))
    expect(rendered.sql).toBe('"t"."name" = $1')
    expect(rendered.params).toEqual(["x' or '1'='1"])
  })

  test('rejects non-finite numbers', () => {
    expect(() => compileRowAccessTermSql({ op: 'eq', column: 'a', value: Number.NaN }, { alias: 't' })).toThrow('[internal]')
  })
})

describe('not terms', () => {
  test('negates a comparison and a combinator', () => {
    expect(render(compileRowAccessTermSql({ op: 'not', term: { op: 'eq', column: 'status', value: 'lost' } }, { alias: 'd' })))
      .toEqual({ sql: 'not ("d"."status" = $1)', params: ['lost'] })
    expect(render(compileRowAccessTermSql({ op: 'not', term: { op: 'or', terms: [] } }, { alias: 'd' })).sql)
      .toBe('not (false)')
  })

  test('not exists admits rows without a related row, nested aliases stay unique', () => {
    const term: RowAccessTerm = {
      op: 'or',
      terms: [
        { op: 'not', term: { op: 'exists', table: 'deal_ext', joinColumn: 'deal_id', where: [] } },
        { op: 'exists', table: 'deal_ext', joinColumn: 'deal_id', where: [{ op: 'in', column: 'company_id', values: ['c1'] }] },
      ],
    }
    expect(render(compileRowAccessTermSql(term, { alias: 'deals' }))).toEqual({
      sql: '(not (exists (select 1 from "deal_ext" as "__ra_0" where "__ra_0"."deal_id" = "deals"."id")) or exists (select 1 from "deal_ext" as "__ra_1" where "__ra_1"."deal_id" = "deals"."id" and "__ra_1"."company_id" in ($1)))',
      params: ['c1'],
    })
  })

  test('validates identifiers inside negated terms', () => {
    expect(() => compileRowAccessTermSql({ op: 'not', term: { op: 'eq', column: 'a;drop', value: 1 } }, { alias: 't' }))
      .toThrow(InvalidAccessIdentifierError)
  })
})

describe('rowAccessTermHasExists', () => {
  test('detects exists under not', () => {
    expect(rowAccessTermHasExists({ op: 'not', term: { op: 'exists', table: 'x', joinColumn: 'y', where: [] } })).toBe(true)
    expect(rowAccessTermHasExists({ op: 'not', term: { op: 'eq', column: 'a', value: 1 } })).toBe(false)
  })

  test('detects nested exists', () => {
    expect(rowAccessTermHasExists({ op: 'eq', column: 'a', value: 1 })).toBe(false)
    expect(rowAccessTermHasExists({
      op: 'or',
      terms: [{ op: 'and', terms: [{ op: 'exists', table: 'x', joinColumn: 'y', where: [] }] }],
    })).toBe(true)
  })
})

describe('compileRowAccessTermsFilter', () => {
  test('compiles comparisons and combinators', () => {
    expect(compileRowAccessTermsFilter([
      { op: 'and', terms: [
        { op: 'eq', column: 'owner_user_id', value: 'u' },
        { op: 'in', column: 'team_id', values: ['t1'] },
        { op: 'isNull', column: 'deleted_at' },
        { op: 'isNull', column: 'closed_at', negate: true },
      ] },
    ])).toEqual({
      $and: [
        { owner_user_id: 'u' },
        { team_id: { $in: ['t1'] } },
        { deleted_at: null },
        { closed_at: { $ne: null } },
      ],
    })
  })

  test('maps columns to properties and ANDs top-level terms', () => {
    expect(compileRowAccessTermsFilter(
      [{ op: 'eq', column: 'owner_user_id', value: 'u' }, { op: 'eq', column: 'team_id', value: 't' }],
      { resolveProperty: (column) => column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) },
    )).toEqual({ $and: [{ ownerUserId: 'u' }, { teamId: 't' }] })
  })

  test('empty or / in match nothing, empty and matches everything', () => {
    expect(compileRowAccessTermsFilter([])).toEqual({ id: { $in: [] } })
    expect(compileRowAccessTermsFilter([{ op: 'in', column: 'a', values: [] }], { primaryKey: 'uuid' }))
      .toEqual({ uuid: { $in: [] } })
    expect(compileRowAccessTermsFilter([{ op: 'and', terms: [] }])).toEqual({})
  })

  test('compiles not to $not and folds constant children', () => {
    expect(compileRowAccessTermsFilter([{ op: 'not', term: { op: 'eq', column: 'status', value: 'lost' } }]))
      .toEqual({ $not: { status: 'lost' } })
    expect(compileRowAccessTermsFilter([{ op: 'not', term: { op: 'and', terms: [] } }])).toEqual({ id: { $in: [] } })
    expect(compileRowAccessTermsFilter([{ op: 'not', term: { op: 'in', column: 'a', values: [] } }])).toEqual({})
  })

  test('returns null for not of exists', () => {
    expect(compileRowAccessTermsFilter([{ op: 'not', term: { op: 'exists', table: 'x', joinColumn: 'y', where: [] } }])).toBeNull()
  })

  test('returns null when a term has exists or an unmapped column', () => {
    expect(compileRowAccessTermsFilter([{ op: 'exists', table: 'x', joinColumn: 'y', where: [] }])).toBeNull()
    expect(compileRowAccessTermsFilter(
      [{ op: 'eq', column: 'unknown', value: 1 }],
      { resolveProperty: () => null },
    )).toBeNull()
  })
})

describe('narrowRowAccessDecision', () => {
  const mine: RowAccessTerm = { op: 'eq', column: 'owner_id', value: 'user-a' }
  const team: RowAccessTerm = { op: 'in', column: 'team_id', values: ['team-a'] }

  test('missing or empty extra terms return the decision unchanged', () => {
    const decision = { kind: 'terms' as const, terms: [team], fingerprint: 'team:a' }
    expect(narrowRowAccessDecision(decision, undefined)).toBe(decision)
    expect(narrowRowAccessDecision(decision, [])).toBe(decision)
    expect(narrowRowAccessDecision(null, [])).toBeNull()
  })

  test('without a decision or with unrestricted, the extra terms apply alone', () => {
    const fromNull = narrowRowAccessDecision(null, [mine])
    expect(fromNull).toMatchObject({ kind: 'terms', terms: [mine] })
    expect(narrowRowAccessDecision({ kind: 'unrestricted' }, [mine])).toEqual(fromNull)
  })

  test('ANDs with a terms decision and changes the fingerprint with the extra terms', () => {
    const decision = { kind: 'terms' as const, terms: [team], fingerprint: 'team:a' }
    const narrowed = narrowRowAccessDecision(decision, [mine])
    expect(narrowed).toMatchObject({ kind: 'terms', terms: [team, mine] })
    const fingerprint = narrowed?.kind === 'terms' ? narrowed.fingerprint : ''
    expect(fingerprint.startsWith('team:a|')).toBe(true)
    const other = narrowRowAccessDecision(decision, [{ ...mine, value: 'user-b' }])
    expect(other?.kind === 'terms' ? other.fingerprint : '').not.toBe(fingerprint)
    expect(render(compileRowAccessDecisionSql(narrowed!, { alias: 'b' })!).sql).toBe('("b"."team_id" in ($1) and "b"."owner_id" = $2)')
  })

  test('never widens deny or a match-nothing terms decision', () => {
    const deny = { kind: 'deny' as const, reason: 'test' }
    expect(narrowRowAccessDecision(deny, [mine])).toBe(deny)
    const none = { kind: 'terms' as const, terms: [], fingerprint: 'none' }
    expect(narrowRowAccessDecision(none, [mine])).toBe(none)
  })
})
