/**
 * PERF-04: a `sales.orders` flat-list page (default sort placed_at desc, id asc as the
 * keyset tiebreaker) sorted the whole organization: no index had a date column. The sales
 * module now ships an index in exactly that order, and the dataset declares it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { datasets as sales } from '../../sales/reports'
import { Migration20261207120000_sales_orders_org_placed_idx as OrdersPlacedIndex } from '../../sales/migrations/Migration20261207120000_sales_orders_org_placed_idx'

function migrationSql(direction: 'up' | 'down'): string[] {
  const statements: string[] = []
  const migration = Object.create(OrdersPlacedIndex.prototype) as InstanceType<typeof OrdersPlacedIndex>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => statements.push(sql)
  void migration[direction]()
  return statements
}

describe('sales.orders placed_at index', () => {
  const orders = sales.find((dataset) => dataset.id === 'sales.orders')!

  it('indexes the scope columns, then the default flat-list order with the id tiebreaker', () => {
    const create = migrationSql('up').find((sql) => sql.startsWith('create index'))
    expect(create).toContain('on "sales_orders" ("organization_id", "tenant_id", "placed_at" desc, "id")')
    expect(create).toContain('where deleted_at is null')
    expect(orders.defaultSort).toEqual([{ field: 'placed_at', dir: 'desc' }])
  })

  it('builds concurrently outside a transaction and drops on down', () => {
    expect(Object.create(OrdersPlacedIndex.prototype).isTransactional()).toBe(false)
    expect(migrationSql('up').every((sql) => sql.includes('concurrently'))).toBe(true)
    expect(migrationSql('down')).toEqual(['drop index concurrently if exists "sales_orders_org_placed_idx";'])
  })

  it('declares only indexed, declared fields as indexed', () => {
    const declared = new Set(orders.fields.map((field) => field.key))
    expect(orders.indexedFields).toContain('placed_at')
    for (const field of orders.indexedFields ?? []) expect(declared.has(field)).toBe(true)
  })

  it('is declared on the entity and recorded in the sales schema snapshot', () => {
    const salesRoot = join(__dirname, '..', '..', 'sales')
    expect(readFileSync(join(salesRoot, 'data', 'entities.ts'), 'utf8')).toContain("name: 'sales_orders_org_placed_idx'")
    const snapshot = JSON.parse(readFileSync(join(salesRoot, 'migrations', '.snapshot-open-mercato.json'), 'utf8')) as {
      tables: Array<{ name: string; indexes: Array<{ keyName: string; expression?: string }> }>
    }
    const index = snapshot.tables.find((table) => table.name === 'sales_orders')?.indexes.find((entry) => entry.keyName === 'sales_orders_org_placed_idx')
    expect(index?.expression).toBe(migrationSql('up').find((sql) => sql.startsWith('create index'))!.replace(' concurrently', '').replace(/;$/, ''))
  })
})
