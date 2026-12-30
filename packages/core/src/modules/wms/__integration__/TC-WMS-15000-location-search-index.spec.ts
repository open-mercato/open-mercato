import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, undoByToken, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['wms', 'audit_logs'],
}

const WAREHOUSES_PATH = '/api/wms/warehouses'
const LOCATIONS_PATH = '/api/wms/locations'

type LocationListItem = {
  id?: string
  code?: string
  type?: string
  warehouse_id?: string
}

type LocationListResponse = {
  items?: LocationListItem[]
}

async function searchLocations(
  request: APIRequestContext,
  token: string,
  params: Record<string, string>,
): Promise<LocationListItem[]> {
  const query = new URLSearchParams({ pageSize: '25', ...params })
  const response = await apiRequest(request, 'GET', `${LOCATIONS_PATH}?${query}`, { token })
  expect(response.status(), `GET ${LOCATIONS_PATH}?${query} should return 200`).toBe(200)
  const body = await readJsonSafe<LocationListResponse>(response)
  return body?.items ?? []
}

test('TC-WMS-15000: newly created, updated, deleted, and undone WMS locations stay searchable via list and picker queries (#15000)', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const scope = getTokenScope(token)
  const stamp = randomUUID().slice(0, 8).toUpperCase()
  const initialCode = `SHELF-${stamp}`
  const updatedCode = `BIN-${stamp}`
  const createUndoCode = `UNDO-${stamp}`
  let warehouseId: string | null = null
  let locationId: string | null = null
  let createUndoLocationId: string | null = null

  try {
    const whRes = await apiRequest(request, 'POST', WAREHOUSES_PATH, {
      token,
      data: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-15000 WH ${stamp}`,
        code: `WH15000-${stamp}`,
        isActive: true,
      },
    })
    expect(whRes.status(), 'POST /api/wms/warehouses should create the fixture warehouse').toBe(201)
    warehouseId = expectId((await readJsonSafe<{ id?: string }>(whRes))?.id, 'Warehouse creation should return an id')

    // 1. Create a new location and verify both global list search and warehouse-scoped picker search find it
    const createRes = await apiRequest(request, 'POST', LOCATIONS_PATH, {
      token,
      data: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: initialCode,
        type: 'bin',
        isActive: true,
      },
    })
    expect(createRes.status(), 'POST /api/wms/locations should create the fixture location').toBe(201)
    locationId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'Location creation should return an id')

    await expect
      .poll(
        async () => (await searchLocations(request, token, { search: initialCode })).map((item) => item.id),
        { timeout: 10_000, message: 'GET /api/wms/locations?search=<code> should return the newly created location' },
      )
      .toContain(locationId)

    const pickerItems = await searchLocations(request, token, {
      warehouseId,
      search: initialCode,
      isActive: 'true',
    })
    expect(pickerItems.map((item) => item.id), 'Warehouse-scoped picker search should return the newly created location').toContain(locationId)

    // 2. Update the location code and verify search reflects the new code and drops the old code
    const updateRes = await apiRequest(request, 'PUT', LOCATIONS_PATH, {
      token,
      data: {
        id: locationId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        code: updatedCode,
      },
    })
    expect(updateRes.status(), 'PUT /api/wms/locations should update the location code').toBe(200)

    await expect
      .poll(
        async () => (await searchLocations(request, token, { search: updatedCode })).map((item) => item.id),
        { timeout: 10_000, message: 'Search should find the location by its updated code' },
      )
      .toContain(locationId)

    await expect
      .poll(
        async () => (await searchLocations(request, token, { search: initialCode })).map((item) => item.id),
        { timeout: 10_000, message: 'Search should no longer match the old location code after update' },
      )
      .not.toContain(locationId)

    // 3. Undo the update (when undo tests are enabled) and verify search reverts to initialCode
    if (!undoTestsDisabled()) {
      const updateOp = expectOperation(updateRes, 'wms.locations.update')
      const undoUpdateRes = await undoByToken(request, token, updateOp.undoToken)
      expect(undoUpdateRes.status(), 'Undo of wms.locations.update should restore the previous code').toBe(200)

      await expect
        .poll(
          async () => (await searchLocations(request, token, { search: initialCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Search should find the location by its original code after update undo' },
        )
        .toContain(locationId)

      await expect
        .poll(
          async () => (await searchLocations(request, token, { search: updatedCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Search should no longer match the reverted code after update undo' },
        )
        .not.toContain(locationId)

      const reUpdateRes = await apiRequest(request, 'PUT', LOCATIONS_PATH, {
        token,
        data: {
          id: locationId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          code: updatedCode,
        },
      })
      expect(reUpdateRes.status(), 'PUT /api/wms/locations should re-apply updatedCode before delete').toBe(200)

      await expect
        .poll(
          async () => (await searchLocations(request, token, { search: updatedCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Search should find the re-updated code before testing delete removal' },
        )
        .toContain(locationId)
    }

    // 4. Delete the location and verify search no longer returns it
    const deleteRes = await apiRequest(request, 'DELETE', `${LOCATIONS_PATH}?id=${encodeURIComponent(locationId)}`, { token })
    expect(deleteRes.status(), 'DELETE /api/wms/locations should archive the location').toBe(200)

    await expect
      .poll(
        async () => (await searchLocations(request, token, { search: updatedCode })).map((item) => item.id),
        { timeout: 10_000, message: 'Deleted location should be removed from search results' },
      )
      .not.toContain(locationId)

    // 5. Undo the delete (when undo tests are enabled) and verify the restored location is searchable again
    if (!undoTestsDisabled()) {
      const deleteOp = expectOperation(deleteRes, 'wms.locations.delete')
      const undoRes = await undoByToken(request, token, deleteOp.undoToken)
      expect(undoRes.status(), 'Undo of wms.locations.delete should restore the location').toBe(200)

      await expect
        .poll(
          async () => (await searchLocations(request, token, { warehouseId: warehouseId!, search: updatedCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Restored location should be searchable again after delete undo' },
        )
        .toContain(locationId)

      // 6. Create a second location, verify it is searchable, then undo create and verify it disappears from search
      const create2Res = await apiRequest(request, 'POST', LOCATIONS_PATH, {
        token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          code: createUndoCode,
          type: 'bin',
          isActive: true,
        },
      })
      expect(create2Res.status(), 'POST /api/wms/locations should create the create-undo fixture location').toBe(201)
      createUndoLocationId = expectId(
        (await readJsonSafe<{ id?: string }>(create2Res))?.id,
        'Second location creation should return an id',
      )

      await expect
        .poll(
          async () => (await searchLocations(request, token, { search: createUndoCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Second location should be searchable immediately after creation' },
        )
        .toContain(createUndoLocationId)

      const create2Op = expectOperation(create2Res, 'wms.locations.create')
      const undoCreateRes = await undoByToken(request, token, create2Op.undoToken)
      expect(undoCreateRes.status(), 'Undo of wms.locations.create should soft-delete the location').toBe(200)

      await expect
        .poll(
          async () => (await searchLocations(request, token, { search: createUndoCode })).map((item) => item.id),
          { timeout: 10_000, message: 'Undone newly created location should be removed from search results' },
        )
        .not.toContain(createUndoLocationId)
    }
  } finally {
    if (createUndoLocationId) {
      await deleteGeneralEntityIfExists(request, token, LOCATIONS_PATH, createUndoLocationId)
    }
    if (locationId) {
      await deleteGeneralEntityIfExists(request, token, LOCATIONS_PATH, locationId)
    }
    if (warehouseId) {
      await deleteGeneralEntityIfExists(request, token, WAREHOUSES_PATH, warehouseId)
    }
  }
})
