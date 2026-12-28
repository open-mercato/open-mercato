import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withMigrationSchema } from '@open-mercato/core/helpers/integration/migrationFixture'
import { Migration20261015120000_catalog as CatalogDerogationsMigration, queryIndexReindexEntityTypes } from '../migrations/Migration20261015120000_catalog'

const CATALOG_COLUMNS = ['omnibus_exempt', 'first_listed_at']

function catalogMigration(): CatalogDerogationsMigration {
  return new CatalogDerogationsMigration({} as never, {} as never)
}

test('TC-CAT-OMNI-006: catalog derogations apply, revert and reapply', async () => {
  await withMigrationSchema(async ({ client, execute, readColumns }) => {
    const productId = randomUUID()
    const variantId = randomUUID()
    const createdAt = '2026-01-02T03:04:05.000Z'
    await client.query(
      'create table catalog_products (id uuid primary key, created_at timestamptz not null)',
    )
    await client.query('create table catalog_product_variants (id uuid primary key)')
    await client.query('insert into catalog_products (id, created_at) values ($1, $2)', [productId, createdAt])
    await client.query('insert into catalog_product_variants (id) values ($1)', [variantId])

    await execute(catalogMigration(), 'up')
    expect(queryIndexReindexEntityTypes).toContain('catalog:catalog_product')
    expect(await readColumns('catalog_products')).toEqual(expect.arrayContaining(CATALOG_COLUMNS))
    expect(await readColumns('catalog_product_variants')).toContain('omnibus_exempt')
    const backfilled = await client.query<{ first_listed_at: Date; omnibus_exempt: boolean }>(
      'select first_listed_at, omnibus_exempt from catalog_products where id = $1',
      [productId],
    )
    expect(backfilled.rows[0]?.first_listed_at?.toISOString()).toBe(createdAt)
    expect(backfilled.rows[0]?.omnibus_exempt).toBe(false)
    const variantExempt = await client.query<{ omnibus_exempt: boolean | null }>(
      'select omnibus_exempt from catalog_product_variants where id = $1',
      [variantId],
    )
    expect(variantExempt.rows[0]?.omnibus_exempt, 'a variant inherits by default').toBeNull()

    await execute(catalogMigration(), 'down')
    expect(await readColumns('catalog_products')).toEqual(['id', 'created_at'])
    expect(await readColumns('catalog_product_variants')).toEqual(['id'])
    const surviving = await client.query<{ id: string; created_at: Date }>(
      'select id, created_at from catalog_products where id = $1',
      [productId],
    )
    expect(surviving.rows).toHaveLength(1)
    expect(surviving.rows[0]?.created_at.toISOString()).toBe(createdAt)

    await execute(catalogMigration(), 'up')
    expect(await readColumns('catalog_products')).toEqual(expect.arrayContaining(CATALOG_COLUMNS))
    const reapplied = await client.query<{ first_listed_at: Date }>(
      'select first_listed_at from catalog_products where id = $1',
      [productId],
    )
    expect(reapplied.rows[0]?.first_listed_at?.toISOString()).toBe(createdAt)
  })
})
