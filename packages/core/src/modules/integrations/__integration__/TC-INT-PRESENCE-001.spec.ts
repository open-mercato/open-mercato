import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createFreshOrgActor, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'integrations', 'example'],
}

type PersonOverview = Record<string, unknown> & {
  _integrations?: Record<string, { externalId?: string; syncStatus?: string }>
}

/**
 * TC-INT-PRESENCE-001: Empty -> cached false -> create -> immediate read -> update -> delete freshness
 * via the OM_INTEGRATION_TEST-gated /api/example/qa-external-id-mappings fixture endpoint.
 */
test.describe('TC-INT-PRESENCE-001: integrations.external-id-mapping presence guard freshness', () => {
  test('invalidates cached empty presence immediately on POST, PATCH, and DELETE in an isolated org', async ({ request }) => {
    let actor: ScopedActor | null = null
    let personId: string | null = null
    let mappingId: string | null = null
    const integrationId = `presence-int-${Date.now()}`

    try {
      actor = await createFreshOrgActor(request, {
        label: 'int-presence',
        features: ['customers.*', 'integrations.view', 'integrations.manage'],
      })
      const token = actor.token

      // 1. Create host record so GET executes presenceGuard and caches `false` on empty fresh org.
      personId = await createPersonFixture(request, token, {
        firstName: 'Presence',
        lastName: 'Guard',
        displayName: `Presence Guard ${Date.now()}`,
      })

      // 2. Pre-read to prime cached `false` for sync_external_id_mappings in this fresh org.
      const preRead = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token })
      expect(preRead.ok(), `Pre-read person failed: ${preRead.status()}`).toBeTruthy()
      const preBody = await readJsonSafe<PersonOverview>(preRead)
      expect(preBody?._integrations).toEqual({})

      // 3. Create the org's first SyncExternalIdMapping through the app's EntityManager.
      const createRes = await apiRequest(request, 'POST', '/api/example/qa-external-id-mappings', {
        token,
        data: {
          integrationId,
          entityType: 'customers.person',
          entityId: personId,
          externalId: 'EXT-PRESENCE-1',
          syncStatus: 'synced',
        },
      })
      expect(createRes.status(), `POST qa-external-id-mappings returned ${createRes.status()}`).toBe(201)
      const created = await readJsonSafe<{ id?: string }>(createRes)
      mappingId = created?.id ?? null
      expect(mappingId).toBeTruthy()

      // 4. Immediately re-read without waiting for the 30s TTL.
      const afterCreate = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token })
      expect(afterCreate.ok(), `Read after create failed: ${afterCreate.status()}`).toBeTruthy()
      const afterCreateBody = await readJsonSafe<PersonOverview>(afterCreate)
      expect(afterCreateBody?._integrations?.[integrationId]).toMatchObject({
        externalId: 'EXT-PRESENCE-1',
        syncStatus: 'synced',
      })

      // 5. Update externalId and verify fresh read.
      const patchRes = await apiRequest(request, 'PATCH', '/api/example/qa-external-id-mappings', {
        token,
        data: { id: mappingId, externalId: 'EXT-PRESENCE-2', syncStatus: 'pending' },
      })
      expect(patchRes.status(), `PATCH qa-external-id-mappings returned ${patchRes.status()}`).toBe(200)

      const afterPatch = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token })
      expect(afterPatch.ok(), `Read after patch failed: ${afterPatch.status()}`).toBeTruthy()
      const afterPatchBody = await readJsonSafe<PersonOverview>(afterPatch)
      expect(afterPatchBody?._integrations?.[integrationId]).toMatchObject({
        externalId: 'EXT-PRESENCE-2',
        syncStatus: 'pending',
      })

      // 6. Delete the mapping and verify immediate empty enrichment.
      const deleteRes = await apiRequest(request, 'DELETE', '/api/example/qa-external-id-mappings', {
        token,
        data: { id: mappingId },
      })
      expect(deleteRes.status(), `DELETE qa-external-id-mappings returned ${deleteRes.status()}`).toBe(200)
      mappingId = null

      const afterDelete = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token })
      expect(afterDelete.ok(), `Read after delete failed: ${afterDelete.status()}`).toBeTruthy()
      const afterDeleteBody = await readJsonSafe<PersonOverview>(afterDelete)
      expect(afterDeleteBody?._integrations).toEqual({})
    } finally {
      try {
        if (mappingId && actor) {
          await apiRequest(request, 'DELETE', '/api/example/qa-external-id-mappings', {
            token: actor.token,
            data: { id: mappingId },
          }).catch(() => undefined)
        }
      } finally {
        try {
          if (personId && actor) {
            await apiRequest(request, 'DELETE', '/api/customers/people', {
              token: actor.token,
              data: { id: personId },
            }).catch(() => undefined)
          }
        } finally {
          await actor?.cleanup()
        }
      }
    }
  })
})
