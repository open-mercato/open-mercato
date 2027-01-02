import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { createCustomEntity, uniqueEntityId } from './helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['auth', 'entities'] }

type StoredEntity = { access_restricted: boolean; is_active: boolean }

async function readEntity(entityId: string): Promise<StoredEntity | undefined> {
  return withClient(async (client) => {
    const result = await client.query<StoredEntity>(
      'select access_restricted, is_active from custom_entities where entity_id = $1',
      [entityId],
    )
    return result.rows[0]
  })
}

function loweringRequests(request: APIRequestContext, token: string, entityId: string): Array<() => Promise<APIResponse>> {
  const label = 'TC-ENTITIES-018 restricted'
  return [
    () => createCustomEntity(request, token, { entityId, label, accessRestricted: false }),
    () => apiRequest(request, 'POST', '/api/entities/entities', { token, data: { entityId, label, isActive: false } }),
    () => apiRequest(request, 'POST', '/api/entities/definitions.batch', {
      token,
      data: { entityId, definitions: [], entityMetadata: { label, accessRestricted: false } },
    }),
    () => apiRequest(request, 'DELETE', '/api/entities/entities', { token, data: { entityId } }),
  ]
}

/**
 * TC-ENTITIES-018: lowering the protection of a restricted custom entity needs the entity's own
 * manage permission; raising it needs only `entities.definitions.manage`.
 */
test.describe('TC-ENTITIES-018: restriction changes of custom entities', () => {
  test('a definitions manager can restrict an entity but cannot open a restricted one', async ({ request }) => {
    const entityId = uniqueEntityId('restricted')
    const manageFeature = `entities.records.${entityId}.manage`
    let definitionsManager: ScopedActor | null = null
    let entityManager: ScopedActor | null = null
    try {
      const adminToken = await getAuthToken(request, 'admin')
      expect((await createCustomEntity(request, adminToken, { entityId, label: 'TC-ENTITIES-018', accessRestricted: false })).status()).toBe(200)

      definitionsManager = await createMinimalRoleUser(request, {
        features: ['entities.definitions.manage', 'entities.records.view', 'entities.records.manage'],
        label: 'entities-018-definitions',
      })
      const raised = await createCustomEntity(request, definitionsManager.token, {
        entityId,
        label: 'TC-ENTITIES-018 restricted',
        accessRestricted: true,
      })
      expect(raised.status(), 'restricting an entity needs no extra permission').toBe(200)

      for (const send of loweringRequests(request, definitionsManager.token, entityId)) {
        const response = await send()
        expect(response.status(), await response.text()).toBe(403)
        expect(await readJsonSafe(response)).toMatchObject({
          code: 'entity_restriction_manage_required',
          requiredFeatures: [manageFeature],
        })
        expect(await readEntity(entityId)).toEqual({ access_restricted: true, is_active: true })
      }

      entityManager = await createMinimalRoleUser(request, {
        features: ['entities.definitions.manage', manageFeature],
        label: 'entities-018-entity',
      })
      const lowered = await createCustomEntity(request, entityManager.token, {
        entityId,
        label: 'TC-ENTITIES-018 open',
        accessRestricted: false,
      })
      expect(lowered.status(), await lowered.text()).toBe(200)
      expect(await readEntity(entityId)).toEqual({ access_restricted: false, is_active: true })
    } finally {
      await definitionsManager?.cleanup()
      await entityManager?.cleanup()
      await withClient((client) => client.query('delete from custom_entities where entity_id = $1', [entityId])).catch(() => undefined)
    }
  })
})
