import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

type ErrorBody = { error?: string; code?: string }

const ENGLISH = { Cookie: 'locale=en' }
const POLISH = { Cookie: 'locale=pl' }

async function createRecord(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.ok(), `POST ${path}: ${response.status()}`).toBeTruthy()
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Missing id in ${path} create response`)
}

test.describe('TC-WMS-LOCATION-PARENT-WAREHOUSE-001: parent location from another warehouse is refused with a translated error and a stable code', () => {
  test('create and update return 422 location_parent_warehouse_mismatch in the request locale', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8).toUpperCase()
    const warehouseIds: string[] = []
    const locationIds: string[] = []

    try {
      for (const label of ['A', 'B']) {
        warehouseIds.push(
          await createRecord(request, token, '/api/wms/warehouses', {
            name: `TC-WMS-LPW ${label} ${suffix}`,
            code: `LPW${label}${suffix}`,
            isActive: true,
          }),
        )
      }
      const [mainWarehouseId, otherWarehouseId] = warehouseIds
      locationIds.push(
        await createRecord(request, token, '/api/wms/locations', {
          warehouseId: mainWarehouseId,
          code: `BIN-${suffix}`,
          type: 'bin',
          isActive: true,
        }),
      )
      locationIds.push(
        await createRecord(request, token, '/api/wms/locations', {
          warehouseId: otherWarehouseId,
          code: `RACK-${suffix}`,
          type: 'rack',
          isActive: true,
        }),
      )
      const [mainLocationId, otherLocationId] = locationIds

      const attempts = [
        {
          method: 'POST',
          data: { warehouseId: mainWarehouseId, parentId: otherLocationId, code: `NEW-${suffix}`, type: 'bin' },
        },
        { method: 'PUT', data: { id: mainLocationId, parentId: otherLocationId } },
      ]
      const expectations = [
        { headers: ENGLISH, message: 'Parent location must belong to the same warehouse.' },
        { headers: POLISH, message: 'Lokalizacja nadrzędna musi należeć do tego samego magazynu.' },
      ]
      for (const attempt of attempts) {
        for (const expected of expectations) {
          const response = await apiRequest(request, attempt.method, '/api/wms/locations', {
            token,
            headers: expected.headers,
            data: attempt.data,
          })
          if (response.ok() && attempt.method === 'POST') {
            const createdId = (await readJsonSafe<{ id?: string }>(response))?.id
            if (createdId) locationIds.push(createdId)
          }
          expect(response.status(), `${attempt.method} ${expected.headers.Cookie}`).toBe(422)
          expect(await readJsonSafe<ErrorBody>(response)).toMatchObject({
            error: expected.message,
            code: 'location_parent_warehouse_mismatch',
          })
        }
      }

      const listResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/locations?ids=${encodeURIComponent(mainLocationId)}&page=1&pageSize=1`,
        { token },
      )
      expect(listResponse.ok()).toBeTruthy()
      const listBody = await readJsonSafe<{ items?: Array<{ id?: string; parent_id?: string | null }> }>(listResponse)
      expect(listBody?.items?.[0]?.parent_id ?? null).toBeNull()
    } finally {
      for (const locationId of locationIds.reverse()) {
        await deleteGeneralEntityIfExists(request, token, '/api/wms/locations', locationId)
      }
      for (const warehouseId of warehouseIds.reverse()) {
        await deleteGeneralEntityIfExists(request, token, '/api/wms/warehouses', warehouseId)
      }
    }
  })
})
