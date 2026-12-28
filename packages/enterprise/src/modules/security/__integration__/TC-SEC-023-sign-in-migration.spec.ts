import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withMigrationSchema } from '@open-mercato/core/helpers/integration/migrationFixture'
import { Migration20261124145207_security as SignInMigration } from '../migrations/Migration20261124145207_security'

const signInTables = [
  'security_known_devices',
  'security_sign_in_attempts',
  'security_sign_in_mfa_receipts',
  'security_sign_in_notification_intents',
]

test('TC-SEC-023: sign-in migration rolls back without losing MFA challenges or unrelated encryption maps', async () => {
  await withMigrationSchema(async ({ client, execute, readColumns }) => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const challengeId = randomUUID()
    const attemptId = randomUUID()
    await client.query('create table mfa_challenges (id uuid primary key, tenant_id uuid not null)')
    await client.query('insert into mfa_challenges values ($1, $2)', [challengeId, tenantId])
    await client.query(`
      create table encryption_maps (
        id uuid primary key, entity_id text not null, tenant_id uuid, organization_id uuid,
        fields_json jsonb not null, is_active boolean not null, deleted_at timestamptz,
        created_at timestamptz not null, updated_at timestamptz not null
      )
    `)
    await client.query(`
      insert into encryption_maps values
        (gen_random_uuid(), 'auth:user', $1, $2, '[{"field":"email"}]', true, null, now(), now())
    `, [tenantId, organizationId])
    const originalMaps = await client.query('select * from encryption_maps')
    const migration = new SignInMigration({} as never, {} as never)

    await execute(migration, 'up')
    for (const table of signInTables) expect(await readColumns(table), table).toContain('id')
    const maps = await client.query("select * from encryption_maps where entity_id = 'security:sign_in_attempt'")
    expect(maps.rows).toEqual([expect.objectContaining({
      tenant_id: tenantId,
      organization_id: organizationId,
      is_active: true,
      fields_json: [
        { field: 'email', hashField: 'email_hash' },
        { field: 'ip_address', hashField: 'ip_hash' },
        { field: 'user_agent' },
      ],
    })])
    await client.query('update mfa_challenges set sign_in_attempt_id = $1 where id = $2', [attemptId, challengeId])
    const duplicate = await client.query(`
      insert into mfa_challenges (id, tenant_id, sign_in_attempt_id) values (gen_random_uuid(), $1, $2)
      on conflict (tenant_id, sign_in_attempt_id) do nothing
    `, [tenantId, attemptId])
    expect(duplicate.rowCount).toBe(0)

    await execute(migration, 'down')
    for (const table of signInTables) expect(await readColumns(table), table).toEqual([])
    expect(await readColumns('mfa_challenges')).toEqual(['id', 'tenant_id'])
    expect((await client.query('select * from mfa_challenges')).rows).toEqual([{ id: challengeId, tenant_id: tenantId }])
    expect((await client.query('select * from encryption_maps')).rows).toEqual(originalMaps.rows)
  })
})
