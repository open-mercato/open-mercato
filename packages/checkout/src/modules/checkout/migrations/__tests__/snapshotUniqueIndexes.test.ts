import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type SnapshotIndex = {
  keyName: string
  columnNames: string[]
  unique: boolean
  where?: string
}

type SnapshotTable = { name: string; indexes: SnapshotIndex[] }

const snapshot = JSON.parse(
  readFileSync(join(__dirname, '..', '.snapshot-open-mercato.json'), 'utf8'),
) as { tables: SnapshotTable[] }

function findIndex(table: string, keyName: string): SnapshotIndex | undefined {
  return snapshot.tables.find((entry) => entry.name === table)?.indexes.find((index) => index.keyName === keyName)
}

describe('checkout migration snapshot: unique indexes deployed by Migration20260319151615', () => {
  it('records the link-bound transaction idempotency index as unique under its deployed name', () => {
    const index = findIndex('checkout_transactions', 'checkout_transactions_organization_id_tenant_id_li_7548d_index')
    expect(index).toBeDefined()
    expect(index?.unique).toBe(true)
    expect(index?.columnNames).toEqual(['organization_id', 'tenant_id', 'link_id', 'idempotency_key'])
    expect(findIndex('checkout_transactions', 'checkout_transactions_organization_id_tenant_id_li_93a69_index')).toBeUndefined()
  })

  it('records the link slug index as a partial unique index over live links', () => {
    const index = findIndex('checkout_links', 'checkout_links_slug_index')
    expect(index).toBeDefined()
    expect(index?.unique).toBe(true)
    expect(index?.columnNames).toEqual(['slug'])
    expect(index?.where).toBe('deleted_at is null')
  })
})
