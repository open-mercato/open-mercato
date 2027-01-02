import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { uniqueEntityId } from './helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['audit_logs', 'auth', 'entities'] }

const ENCRYPTION_API = '/api/entities/encryption'
const AUDIT_ENTITY_IDS = ['audit_logs:action_log', 'audit_logs:access_log', 'audit_logs:command_recovery_operation']

type RefusalBody = { code?: string; error?: string }
type ActionLogItem = {
  commandId: string
  actorUserId: string | null
  undoToken: string | null
  snapshotBefore: unknown
  snapshotAfter: { entityId?: string } | null
}

function saveMap(request: APIRequestContext, token: string, data: Record<string, unknown>) {
  return apiRequest(request, 'POST', ENCRYPTION_API, { token, data: { isActive: true, ...data } })
}

async function readStoredMaps(entityId: string, organizationId: string): Promise<unknown[]> {
  return withClient(async (client) => {
    const result = await client.query(
      `select id, fields_json, is_active, updated_at from encryption_maps
        where entity_id = $1 and (organization_id = $2 or organization_id is null)
        order by id`,
      [entityId, organizationId],
    )
    return result.rows
  })
}

/**
 * TC-ENTITIES-017: encryption settings follow the rules of the module that owns the data.
 * Audit tables keep their declared settings, a lookup hash column must be declared for the field,
 * and every accepted change is recorded in the action log.
 */
test.describe('TC-ENTITIES-017: encryption settings rules', () => {
  test('audit tables refuse changed settings', async ({ request }) => {
    let actor: ScopedActor | null = null
    try {
      actor = await createMinimalRoleUser(request, { features: ['entities.definitions.manage'], label: 'entities-017-locked' })
      for (const entityId of AUDIT_ENTITY_IDS) {
        const before = await readStoredMaps(entityId, actor.homeOrgId)
        const response = await saveMap(request, actor.token, { entityId, fields: [{ field: 'id' }] })

        expect(response.status(), `${entityId} settings must not be editable`).toBe(400)
        expect(await readJsonSafe<RefusalBody>(response)).toMatchObject({
          code: 'encryption_settings_locked',
          error: expect.any(String),
        })
        expect(await readStoredMaps(entityId, actor.homeOrgId)).toEqual(before)
      }
    } finally {
      await actor?.cleanup()
    }
  })

  test('the settings page does not offer audit tables', async ({ page, request }) => {
    await getAuthToken(request, 'admin')
    await login(page, 'admin')
    await page.goto('/backend/config/encryption', { waitUntil: 'load' })
    const entityPicker = page.getByRole('combobox').first()
    await expect(entityPicker).toBeEnabled({ timeout: 15_000 })
    await entityPicker.click()
    await expect(page.getByRole('option').first()).toBeVisible()
    await expect(page.getByRole('option', { name: /audit_logs:/ })).toHaveCount(0)
  })

  test('an undeclared hash column is refused and an accepted change is recorded', async ({ request }) => {
    const entityId = uniqueEntityId('secret_box')
    let actor: ScopedActor | null = null
    try {
      actor = await createMinimalRoleUser(request, {
        features: ['entities.definitions.manage', 'audit_logs.view_self'],
        label: 'entities-017-logged',
      })

      const refused = await saveMap(request, actor.token, { entityId, fields: [{ field: 'secret_note', hashField: 'id' }] })
      expect(refused.status()).toBe(400)
      expect(await readJsonSafe<RefusalBody>(refused)).toMatchObject({ code: 'encryption_hash_field_not_allowed' })
      expect(await readStoredMaps(entityId, actor.homeOrgId)).toEqual([])

      expect((await saveMap(request, actor.token, { entityId, fields: [{ field: 'secret_note' }] })).status()).toBe(200)
      expect((await saveMap(request, actor.token, { entityId, fields: [{ field: 'secret_note' }], isActive: false })).status()).toBe(200)

      const logs = await apiRequest(
        request,
        'GET',
        '/api/audit_logs/audit-logs/actions?resourceKind=entities.encryption_map&pageSize=50',
        { token: actor.token },
      )
      expect(logs.status()).toBe(200)
      const entries = ((await readJsonSafe<{ items: ActionLogItem[] }>(logs))?.items ?? [])
        .filter((item) => item.snapshotAfter?.entityId === entityId)
      expect(entries).toHaveLength(2)
      for (const entry of entries) {
        expect(entry).toMatchObject({
          commandId: 'entities.encryption_maps.upsert',
          actorUserId: actor.userId,
          undoToken: null,
        })
      }
      expect(entries.find((entry) => entry.snapshotBefore)).toMatchObject({
        snapshotBefore: { entityId, fields: [{ field: 'secret_note' }], isActive: true },
        snapshotAfter: { entityId, fields: [{ field: 'secret_note' }], isActive: false },
      })
    } finally {
      await withClient((client) => client.query('delete from encryption_maps where entity_id = $1', [entityId])).catch(() => undefined)
      await actor?.cleanup()
    }
  })
})
