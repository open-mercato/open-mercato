/**
 * #11537: PostgreSQL carries at most 65,535 bind parameters per statement, so a large
 * `$in` / `$nin` list has to reach the driver as one array parameter.
 */
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { ARRAY_BOUND_LIST_THRESHOLD, buildArrayBoundListPredicate } from '../array-bound-list'
import { BasicQueryEngine } from '../engine'

const database = new Kysely<any>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} })

const ids = Array.from({ length: 70_000 }, (_, index) => `id-${index}`)
const select = () => database.selectFrom('records').select('id')

describe('buildArrayBoundListPredicate', () => {
  test('keeps the plain list form for short lists, non-string values and computed expressions', () => {
    expect(buildArrayBoundListPredicate('id', 'in', ids.slice(0, ARRAY_BOUND_LIST_THRESHOLD))).toBeNull()
    expect(buildArrayBoundListPredicate('id', 'in', [...ids, 1])).toBeNull()
    expect(buildArrayBoundListPredicate('id', 'nin', [...ids, null])).toBeNull()
    expect(buildArrayBoundListPredicate(sql`lower(id)`, 'in', ids)).toBeNull()
  })

  test.each([
    ['in', '"records"."id" = any($1)'],
    ['nin', '"records"."id" <> all($1)'],
  ] as const)('binds a large %s list as a single parameter', (op, expected) => {
    const compiled = select().where(buildArrayBoundListPredicate('records.id', op, ids)!).compile()
    expect(compiled.sql).toContain(expected)
    expect(compiled.parameters).toEqual([ids])
  })
})

describe('BasicQueryEngine large $in/$nin lists (#11537)', () => {
  const engine = new BasicQueryEngine({} as any, () => ({}) as any)

  test.each(['in', 'nin'])('AND path binds one parameter for %s', (op) => {
    const query = (engine as any).applyColumnOp(select(), 'records.id', op, ids)
    expect(query.compile().parameters).toHaveLength(1)
  })

  test.each(['in', 'nin'])('OR-group path binds one parameter for %s', (op) => {
    const query = select().where((eb: any) => (engine as any).buildColumnOpExpression(eb, 'records.id', op, ids))
    expect(query.compile().parameters).toHaveLength(1)
  })
})
