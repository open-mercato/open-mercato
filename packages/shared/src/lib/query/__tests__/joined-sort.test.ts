import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { resolveJoins, type ResolvedJoin } from '../join-utils'
import { buildJoinedSortExpressions, resolveJoinedSorts, type JoinedSortSkipReason } from '../joined-sort'
import { SortDir, type QueryJoinEdge, type Sort } from '../types'

const db = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const edges: QueryJoinEdge[] = [
  { alias: 'customer', table: 'customer_entities', entityId: 'customers:customer_entity', from: { field: 'customer_entity_id' }, to: { field: 'id' }, cardinality: 'one' },
  { alias: 'owner', table: 'users', from: { alias: 'customer', field: 'owner_user_id' }, to: { field: 'id' }, cardinality: 'one' },
  { alias: 'lines', table: 'sales_order_lines', from: { field: 'id' }, to: { field: 'order_id' } },
  { alias: 'product', table: 'catalog_products', from: { alias: 'lines', field: 'product_id' }, to: { field: 'id' }, cardinality: 'one' },
]

const columns: Record<string, string[]> = {
  customer_entities: ['id', 'tenant_id', 'display_name', 'tax_id'],
  users: ['id', 'email'],
  sales_order_lines: ['id', 'order_id', 'product_id'],
  catalog_products: ['id', 'sku'],
}

function joinMapOf(joins: QueryJoinEdge[]): Map<string, ResolvedJoin> {
  return new Map(resolveJoins('sales_orders', joins, () => null).map((join) => [join.alias, join]))
}

async function resolve(sorts: Sort[]) {
  const skipped: Array<[string, JoinedSortSkipReason]> = []
  const resolved = await resolveJoinedSorts(sorts, {
    joinMap: joinMapOf(edges),
    baseTable: 'sales_orders',
    columnExists: async (table, column) => (columns[table] ?? []).includes(column),
    isEncryptedColumn: async (entityId, column) => entityId === 'customers:customer_entity' && column === 'tax_id',
    onSkip: (field, reason) => skipped.push([field, reason]),
  })
  return { resolved, skipped }
}

describe('resolveJoinedSorts', () => {
  test('accepts a column of a to-one join and of a to-one chain', async () => {
    const { resolved, skipped } = await resolve([
      { field: 'customer.display_name', dir: SortDir.Desc },
      { field: 'owner.email' },
    ])
    expect(skipped).toEqual([])
    expect(resolved.get('customer.display_name')).toMatchObject({ alias: 'customer', column: 'display_name' })
    expect(resolved.get('owner.email')?.chain.map((join) => join.alias)).toEqual(['customer', 'owner'])
  })

  test('leaves base columns, custom fields and unknown aliases to the caller', async () => {
    const { resolved, skipped } = await resolve([
      { field: 'placed_at' },
      { field: 'cf:priority' },
      { field: 'missing.display_name' },
    ])
    expect(resolved.size).toBe(0)
    expect(skipped).toEqual([])
  })

  test.each<[string, Sort, JoinedSortSkipReason]>([
    ['an edge without cardinality', { field: 'lines.product_id' }, 'to_many_join'],
    ['a to-one edge behind a to-many edge', { field: 'product.sku' }, 'to_many_join'],
    ['a column that is not an identifier', { field: 'customer.display_name desc, (select 1)' }, 'invalid_column'],
    ['a nested path', { field: 'customer.owner.email' }, 'invalid_column'],
    ['a column the joined table does not have', { field: 'customer.secret_note' }, 'unknown_column'],
    ['an encrypted joined column', { field: 'customer.tax_id' }, 'encrypted_column'],
    ['fallback columns', { field: 'customer.display_name', fallbackFields: ['placed_at'] }, 'fallback_fields'],
  ])('skips %s and reports why', async (_name, sort, reason) => {
    const { resolved, skipped } = await resolve([sort])
    expect(resolved.size).toBe(0)
    expect(skipped).toEqual([[sort.field, reason]])
  })
})

describe('buildJoinedSortExpressions', () => {
  test('orders by a scoped scalar subquery and leaves the outer FROM untouched', async () => {
    const { resolved } = await resolve([{ field: 'owner.email' }])
    const expressions = await buildJoinedSortExpressions(resolved, {
      db,
      baseTable: 'sales_orders',
      qualifyBase: (column) => `sales_orders.${column}`,
      applyAliasScope: (builder, alias) => builder.where(`${alias}.tenant_id`, '=', 't1'),
    })
    const compiled = db.selectFrom('sales_orders')
      .select('sales_orders.id')
      .orderBy(expressions.get('owner.email')!, 'desc')
      .compile()

    expect(compiled.sql).toBe(
      'select "sales_orders"."id" from "sales_orders" order by ('
      + 'select "owner"."email" as "sort_value" from "customer_entities" as "customer"'
      + ' left join "users" as "owner" on "owner"."id" = "customer"."owner_user_id"'
      + ' where "customer"."tenant_id" = $1 and "customer"."id" = "sales_orders"."customer_entity_id"'
      + ' and "owner"."tenant_id" = $2 limit $3) desc',
    )
    expect(compiled.parameters).toEqual(['t1', 't1', 1])
  })
})
