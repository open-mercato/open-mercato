import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withMigrationSchema } from '@open-mercato/core/helpers/integration/migrationFixture'
import { Migration20261015120000_sales_line_omnibus_snapshot as SalesSnapshotMigration } from '../migrations/Migration20261015120000_sales_line_omnibus_snapshot'
import { Migration20261120010000_sales_omnibus_exact_decimal as SalesExactDecimalMigration } from '../migrations/Migration20261120010000_sales_omnibus_exact_decimal'
import { Migration20261209120000_sales_omnibus_reference_money as SalesMoneyMigration } from '../migrations/Migration20261209120000_sales_omnibus_reference_money'

function salesMigration(): SalesSnapshotMigration {
  return new SalesSnapshotMigration({} as never, {} as never)
}

test('TC-SALES-OMNI-001: sales snapshots preserve exact prices across migration upgrades', async () => {
  await withMigrationSchema(async ({ client, execute, readColumns }) => {
    const orderLineId = randomUUID()
    const quoteLineId = randomUUID()
    await client.query('create table sales_order_lines (id uuid primary key)')
    await client.query('create table sales_quote_lines (id uuid primary key)')
    await client.query('insert into sales_order_lines (id) values ($1)', [orderLineId])
    await client.query('insert into sales_quote_lines (id) values ($1)', [quoteLineId])

    await execute(salesMigration(), 'up')
    for (const table of ['sales_order_lines', 'sales_quote_lines']) {
      expect(await readColumns(table)).toEqual(
        expect.arrayContaining([
          'omnibus_reference_net',
          'omnibus_reference_gross',
          'omnibus_promotion_anchor_at',
          'omnibus_applicability_reason',
          'is_personalized',
          'personalization_reason',
        ]),
      )
      for (const reference of ['100000000000000', '123.1234567890123456789']) {
        const id = randomUUID()
        await client.query(`insert into "${table}" (id, omnibus_reference_net, omnibus_reference_gross) values ($1, $2, $2)`, [id, reference])
        const persisted = await client.query<{ net: string; gross: string }>(`select omnibus_reference_net::text as net, omnibus_reference_gross::text as gross from "${table}" where id = $1`, [id])
        expect(persisted.rows[0]).toEqual({ net: reference, gross: reference })
        await client.query(`delete from "${table}" where id = $1`, [id])
      }
    }

    for (const table of ['sales_order_lines', 'sales_quote_lines']) {
      await client.query(`alter table "${table}" alter column omnibus_reference_net type numeric(18,4), alter column omnibus_reference_gross type numeric(18,4)`)
    }
    await execute(new SalesExactDecimalMigration({} as never, {} as never), 'up')
    for (const table of ['sales_order_lines', 'sales_quote_lines']) {
      const id = table === 'sales_order_lines' ? orderLineId : quoteLineId
      const reference = '100000000000000.123456789'
      await client.query(`update "${table}" set omnibus_reference_net = $1, omnibus_reference_gross = $1 where id = $2`, [reference, id])
      const persisted = await client.query<{ reference: string }>(`select omnibus_reference_gross::text as reference from "${table}" where id = $1`, [id])
      expect(persisted.rows[0].reference).toBe(reference)
    }

    await execute(salesMigration(), 'down')
    expect(await readColumns('sales_order_lines')).toEqual(['id'])
    expect(await readColumns('sales_quote_lines')).toEqual(['id'])
    await execute(salesMigration(), 'up')
    expect(await readColumns('sales_quote_lines')).toContain('omnibus_reference_gross')
  })
})

test('TC-SALES-OMNI-001: upgrading a populated snapshot preserves the amount and its scoped currency', async () => {
  await withMigrationSchema(async ({ client, execute }) => {
    const tables = ['sales_order_lines', 'sales_quote_lines']
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const amount = '100000000000000.1234567890123456789'
    const forward = new SalesMoneyMigration({} as never, {} as never)
    for (const table of tables) {
      await client.query(`create table "${table}" (tenant_id uuid, organization_id uuid, currency_code text)`)
    }
    await execute(salesMigration(), 'up')
    await execute(forward, 'up')
    await execute(forward, 'down')

    await client.query('create table currencies (tenant_id uuid, organization_id uuid, code text, decimal_places int)')
    await client.query(
      "insert into currencies values ($1, $2, 'EUR', 2), ($3, $4, 'EUR', 4)",
      [randomUUID(), organizationId, tenantId, randomUUID()],
    )
    for (const table of tables) {
      await client.query(
        `insert into "${table}" (tenant_id, organization_id, currency_code, omnibus_reference_gross) values ($1, $2, 'EUR', $3)`,
        [tenantId, organizationId, amount],
      )
    }

    await client.query('savepoint before_currency_upgrade')
    await expect(execute(forward, 'up')).rejects.toThrow('Missing scoped currency')
    await client.query('rollback to savepoint before_currency_upgrade')
    await client.query("insert into currencies values ($1, $2, 'EUR', 3)", [tenantId, organizationId])
    await execute(forward, 'up')
    for (const table of tables) {
      const { rows } = await client.query(`
        select omnibus_reference_gross_amount::text as amount,
               omnibus_reference_gross_currency_code as code,
               omnibus_reference_gross_currency_decimal_places as places,
               omnibus_reference_net_amount as net,
               omnibus_reference_net_currency_code as net_code,
               omnibus_reference_net_currency_decimal_places as net_places
        from "${table}"
      `)
      expect(rows).toEqual([{ amount, code: 'EUR', places: 3, net: null, net_code: null, net_places: null }])
    }
    await execute(forward, 'down')
    for (const table of tables) {
      const { rows } = await client.query(`select omnibus_reference_gross::text as amount from "${table}"`)
      expect(rows).toEqual([{ amount }])
    }
  })
})
