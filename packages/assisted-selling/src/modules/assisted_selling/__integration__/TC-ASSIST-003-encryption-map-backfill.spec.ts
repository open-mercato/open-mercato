import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { Migration20261218133900_assisted_selling } from '../migrations/Migration20261218133900_assisted_selling'

/**
 * TC-ASSIST-003: the assisted_selling encryption-map backfill (spec §10.4 "Encryption on upgrade",
 * step AS2a). Runs migration B's SQL against a temporary copy of `encryption_maps`, so the real
 * table is never touched.
 */
const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(runtimeAppRoot, '.env') })
}

type PgClient = InstanceType<typeof Client>
type FieldRule = { field: string }

const MESSAGE_ENTITY = 'assisted_selling:assisted_selling_message'
const PARTICIPANT_ENTITY = 'assisted_selling:assisted_selling_participant'
const PROPOSAL_ENTITY = 'assisted_selling:assisted_selling_proposal'

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-ASSIST-003')
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function collectMigrationSql(): Promise<string[]> {
  const migration = Object.create(Migration20261218133900_assisted_selling.prototype) as Migration20261218133900_assisted_selling
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  await migration.up()
  return statements
}

async function runMigrationAgainst(client: PgClient, tableName: string): Promise<void> {
  for (const statement of await collectMigrationSql()) {
    await client.query(statement.replaceAll('"encryption_maps"', `"${tableName}"`))
  }
}

async function readMaps(client: PgClient, tableName: string, tenantId: string) {
  const result = await client.query<{ entity_id: string; fields_json: FieldRule[]; is_active: boolean }>(
    `select entity_id, fields_json, is_active from ${tableName}
     where tenant_id = $1 and entity_id like 'assisted_selling:%' and deleted_at is null
     order by entity_id`,
    [tenantId],
  )
  return result.rows
}

test.describe('TC-ASSIST-003: assisted selling encryption map backfill migration', () => {
  test('adds the three maps, appends a missing field without dropping custom ones, skips scopes without maps, and is idempotent', async () => {
    await withDatabase(async (client) => {
      const tableName = 'encryption_maps_assisted_selling_backfill_test'
      await client.query(`create temporary table ${tableName} (like encryption_maps including defaults)`)

      const tenantWithMaps = '00000000-0000-0000-0000-00000000a501'
      const tenantWithCustomMap = '00000000-0000-0000-0000-00000000a502'
      const tenantWithoutMaps = '00000000-0000-0000-0000-00000000a503'

      await client.query(
        `insert into ${tableName}
          (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at, deleted_at)
         values
          ('20000000-0000-0000-0000-000000000001', 'auth:user', $1, null, '[{"field":"email"}]'::jsonb, true, now(), now(), null),
          ('20000000-0000-0000-0000-000000000002', 'auth:user', $2, null, '[{"field":"email"}]'::jsonb, true, now(), now(), null),
          ('20000000-0000-0000-0000-000000000003', $4, $2, null, '[{"field":"admin_custom_field"}]'::jsonb, true, now(), now(), null),
          ('20000000-0000-0000-0000-000000000004', 'auth:user', $3, null, '[{"field":"email"}]'::jsonb, false, now(), now(), null)`,
        [tenantWithMaps, tenantWithCustomMap, tenantWithoutMaps, MESSAGE_ENTITY],
      )

      await runMigrationAgainst(client, tableName)

      const expectedMaps = [
        { entity_id: MESSAGE_ENTITY, fields_json: [{ field: 'body' }], is_active: true },
        { entity_id: PARTICIPANT_ENTITY, fields_json: [{ field: 'displayName' }], is_active: true },
        { entity_id: PROPOSAL_ENTITY, fields_json: [{ field: 'rejectionReason' }], is_active: true },
      ]
      expect(await readMaps(client, tableName, tenantWithMaps)).toEqual(expectedMaps)

      const customScope = await readMaps(client, tableName, tenantWithCustomMap)
      expect(customScope.map((row) => row.entity_id)).toEqual([MESSAGE_ENTITY, PARTICIPANT_ENTITY, PROPOSAL_ENTITY])
      const customMessageFields = customScope.find((row) => row.entity_id === MESSAGE_ENTITY)!.fields_json.map((rule) => rule.field)
      expect(customMessageFields.sort()).toEqual(['admin_custom_field', 'body'])

      expect(await readMaps(client, tableName, tenantWithoutMaps)).toEqual([])

      const snapshot = await client.query(`select id, entity_id, tenant_id, fields_json, is_active from ${tableName} order by id`)
      await runMigrationAgainst(client, tableName)
      const afterRerun = await client.query(`select id, entity_id, tenant_id, fields_json, is_active from ${tableName} order by id`)
      expect(afterRerun.rows).toEqual(snapshot.rows)
    })
  })
})
