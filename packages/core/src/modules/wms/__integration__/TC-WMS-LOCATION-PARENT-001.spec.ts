import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

type LocationListResponse = { items?: Array<{ id?: string; parent_id?: string | null }> }

async function createFixture(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.ok(), `Failed POST ${path}: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `Missing id in ${path} create response`)
}

async function readParentId(request: APIRequestContext, token: string, id: string): Promise<string | null | undefined> {
  const response = await apiRequest(request, 'GET', `/api/wms/locations?ids=${encodeURIComponent(id)}&page=1&pageSize=1`, { token })
  expect(response.ok()).toBeTruthy()
  const body = await readJsonSafe<LocationListResponse>(response)
  return body?.items?.find((item) => item.id === id)?.parent_id
}

test.describe('TC-WMS-LOCATION-PARENT-001: WMS location parent cannot form a cycle', () => {
  test('rejects a location as its own parent or under its own descendant, still allows an unrelated parent, and lets only one of two crossing moves win', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const suffix = randomUUID().slice(0, 8)
    let warehouseId: string | null = null
    const locationIds: string[] = []

    try {
      warehouseId = await createFixture(request, token, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-LOC-PARENT WH ${suffix}`,
        code: `TCLP${suffix}`,
        isActive: true,
      })
      const createLocation = async (code: string, parentId: string | null) => {
        const id = await createFixture(request, token, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          parentId,
          code: `${code}-${suffix}`,
          type: 'bin',
          isActive: true,
        })
        locationIds.unshift(id)
        return id
      }
      const rootId = await createLocation('RACK', null)
      const childId = await createLocation('SHELF', rootId)
      const grandchildId = await createLocation('BIN', childId)
      const otherId = await createLocation('RACK2', null)

      for (const parentId of [rootId, grandchildId]) {
        const rejected = await apiRequest(request, 'PUT', '/api/wms/locations', {
          token,
          data: { id: rootId, parentId },
        })
        expect(rejected.status()).toBe(422)
        const body = await readJsonSafe<{ code?: string; error?: string }>(rejected)
        expect(body?.code).toBe('location_parent_cycle')
        expect(body?.error).toBeTruthy()
        expect(await readParentId(request, token, rootId)).toBeNull()
      }

      const allowed = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token,
        data: { id: rootId, parentId: otherId },
      })
      expect(allowed.status()).toBe(200)
      expect(await readParentId(request, token, rootId)).toBe(otherId)
      expect(await readParentId(request, token, childId)).toBe(rootId)

      const raceA = await createLocation('RACE-A', null)
      const raceB = await createLocation('RACE-B', null)
      const raced = await Promise.all([
        apiRequest(request, 'PUT', '/api/wms/locations', { token, data: { id: raceA, parentId: raceB } }),
        apiRequest(request, 'PUT', '/api/wms/locations', { token, data: { id: raceB, parentId: raceA } }),
      ])
      expect(raced.map((response) => response.status()).sort((left, right) => left - right)).toEqual([200, 422])
      const loser = raced.find((response) => response.status() === 422)
      if (!loser) throw new Error('Expected one crossing move to be rejected')
      expect((await readJsonSafe<{ code?: string }>(loser))?.code).toBe('location_parent_cycle')
      const raceParents = [await readParentId(request, token, raceA), await readParentId(request, token, raceB)]
      expect(raceParents.filter((parentId) => parentId === null)).toHaveLength(1)
    } finally {
      for (const id of locationIds) {
        await apiRequest(request, 'PUT', '/api/wms/locations', { token, data: { id, parentId: null } }).catch(() => undefined)
      }
      for (const id of locationIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', id)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
    }
  })
})
