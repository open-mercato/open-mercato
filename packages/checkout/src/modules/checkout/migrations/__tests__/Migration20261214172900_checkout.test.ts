import { Migration20261214172900_checkout } from '../Migration20261214172900_checkout'

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261214172900_checkout.prototype) as Migration20261214172900_checkout
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql.replace(/\s+/g, ' ').trim()),
  })
  await migration[direction]()
  return statements
}

describe('Migration20261214172900_checkout (checkout session encryption map backfill)', () => {
  it('backfills the checkout_session map with its four PII fields for pre-existing scopes', async () => {
    const statements = await collectSql('up')

    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain(`'checkout:checkout_session'`)
    for (const field of ['email', 'phone', 'shipping_address', 'billing_address']) {
      expect(statements[0]).toContain(`'[{"field":"${field}"}]'::jsonb`)
    }
    expect(statements[0]).toContain("to_regclass('encryption_maps') is null")
    expect(statements[0]).toContain('not exists')
  })

  it('is forward-only: down() never removes admin-edited or tenant-seeded maps', async () => {
    await expect(collectSql('down')).resolves.toEqual([])
  })
})
