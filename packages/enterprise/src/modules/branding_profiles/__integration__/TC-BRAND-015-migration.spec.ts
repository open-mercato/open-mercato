import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { Migration20261211114544_branding_profiles } from '../migrations/Migration20261211114544_branding_profiles'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles'],
}

async function runMigration(client: IntegrationDbClient, direction: 'up' | 'down') {
  const statements: string[] = []
  const migration = Object.create(Migration20261211114544_branding_profiles.prototype) as Migration20261211114544_branding_profiles
  Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
  await migration[direction]()
  for (const statement of statements) await client.query(statement)
}

test('TC-BRAND-015: migration creates and rolls back branding tables and enforces one current profile per tenant', async () => {
  const schema = `branding_test_${randomUUID().replaceAll('-', '')}`
  const insertProfile = `insert into branding_profiles (tenant_id, created_at, updated_at, deleted_at)
    values ($1, now(), now(), $2)`
  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query(`create schema "${schema}"`)
      await client.query(`set local search_path to "${schema}", pg_catalog`)
      const readRelations = async () => (await client.query(
        `select to_regclass('branding_profiles') as profiles,
          to_regclass('branding_logo_assets') as assets,
          to_regclass('branding_profiles_tenant_active_unique') as profile_index`,
      )).rows[0]
      const installed = {
        profiles: 'branding_profiles',
        assets: 'branding_logo_assets',
        profile_index: 'branding_profiles_tenant_active_unique',
      }

      await runMigration(client, 'up')
      expect(await readRelations()).toEqual(installed)

      const tenantId = randomUUID()
      await client.query(insertProfile, [tenantId, null])
      await client.query('savepoint duplicate_profile')
      await expect(client.query(insertProfile, [tenantId, null])).rejects.toMatchObject({
        code: '23505',
        constraint: 'branding_profiles_tenant_active_unique',
      })
      await client.query('rollback to savepoint duplicate_profile')
      await client.query('release savepoint duplicate_profile')
      await client.query(insertProfile, [tenantId, new Date()])
      await client.query(insertProfile, [randomUUID(), null])

      await runMigration(client, 'down')
      expect(await readRelations()).toEqual({ profiles: null, assets: null, profile_index: null })
      await runMigration(client, 'up')
      expect(await readRelations()).toEqual(installed)
    } finally {
      await client.query('rollback')
    }
  })
})
