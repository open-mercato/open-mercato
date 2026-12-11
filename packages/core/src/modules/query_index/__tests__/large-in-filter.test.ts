/**
 * #11537: `HybridQueryEngine` must bind a large `$in` / `$nin` list as one array parameter,
 * because PostgreSQL carries at most 65,535 bind parameters per statement.
 */
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { HybridQueryEngine } from '../lib/engine'

const database = new Kysely<any>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} })

const ids = Array.from({ length: 70_000 }, (_, index) => `id-${index}`)
const select = () => database.selectFrom('records').select('id')

describe('HybridQueryEngine large $in/$nin lists (#11537)', () => {
  const engine = new HybridQueryEngine({} as any, {} as any)

  test.each(['in', 'nin'])('AND path binds one parameter for %s', (op) => {
    const query = (engine as any).applyColumnFilter(select(), 'records.id', { field: 'id', op, value: ids })
    expect(query.compile().parameters).toHaveLength(1)
  })

  test.each(['in', 'nin'])('OR-group path binds one parameter for %s', (op) => {
    const query = select().where((eb: any) => (engine as any).buildColumnFilterExpression(eb, 'records.id', op, ids))
    expect(query.compile().parameters).toHaveLength(1)
  })
})
