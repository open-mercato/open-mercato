import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

const WMS_CONFIG_FEATURES = ['wms.view', 'wms.manage_warehouses', 'wms.manage_zones', 'wms.manage_locations']

type ListResponse = { items?: Array<Record<string, unknown>> }

async function readRecord(
  request: APIRequestContext,
  token: string,
  path: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  const response = await apiRequest(request, 'GET', `${path}?ids=${encodeURIComponent(id)}&page=1&pageSize=10`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<ListResponse>(response)
  return (body?.items ?? []).find((item) => item.id === id) ?? null
}

test.describe('TC-WMS-038: Moving a location or zone to another warehouse re-checks parent and code', () => {
  test('a move without parentId or a changed code detaches the stale parent and returns 409 on a code clash', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', WMS_CONFIG_FEATURES)
    const created: Array<{ path: string; id: string }> = []
    const create = async (path: string, data: Record<string, unknown>) => {
      const id = await createCrudFixture(request, adminToken, path, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        ...data,
      })
      created.push({ path, id })
      return id
    }

    try {
      const sourceId = await create('/api/wms/warehouses', { name: `TC-WMS-038 Source ${suffix}`, code: `TCW38S${suffix}` })
      const targetId = await create('/api/wms/warehouses', { name: `TC-WMS-038 Target ${suffix}`, code: `TCW38T${suffix}` })
      const rackId = await create('/api/wms/locations', { warehouseId: sourceId, code: `RACK-${suffix}`, type: 'rack' })
      const binId = await create('/api/wms/locations', { warehouseId: sourceId, parentId: rackId, code: `BIN-${suffix}`, type: 'bin' })
      const clashId = await create('/api/wms/locations', { warehouseId: sourceId, code: `CLASH-${suffix}`, type: 'bin' })
      await create('/api/wms/locations', { warehouseId: targetId, code: `CLASH-${suffix}`, type: 'bin' })
      const zoneId = await create('/api/wms/zones', { warehouseId: sourceId, code: `ZONE-${suffix}`, name: `Zone ${suffix}` })
      await create('/api/wms/zones', { warehouseId: targetId, code: `ZONE-${suffix}`, name: `Zone ${suffix}` })

      const moved = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: binId, warehouseId: targetId, code: `BIN-${suffix}` },
      })
      expect(moved.status()).toBe(200)
      const movedBin = await readRecord(request, adminToken, '/api/wms/locations', binId)
      expect(movedBin?.warehouse_id).toBe(targetId)
      expect(movedBin?.parent_id ?? null).toBeNull()

      const locationClash = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: clashId, warehouseId: targetId, code: `CLASH-${suffix}` },
      })
      expect(locationClash.status()).toBe(409)
      expect(await readJsonSafe<{ error?: string }>(locationClash)).toMatchObject({
        error: 'Location code already exists in this warehouse.',
      })
      expect((await readRecord(request, adminToken, '/api/wms/locations', clashId))?.warehouse_id).toBe(sourceId)

      const zoneClash = await apiRequest(request, 'PUT', '/api/wms/zones', {
        token: adminToken,
        data: { id: zoneId, warehouseId: targetId },
      })
      expect(zoneClash.status()).toBe(409)
      expect(await readJsonSafe<{ error?: string }>(zoneClash)).toMatchObject({
        error: 'Zone code already exists in this warehouse.',
      })
      expect((await readRecord(request, adminToken, '/api/wms/zones', zoneId))?.warehouse_id).toBe(sourceId)
    } finally {
      for (const entry of [...created].reverse()) {
        await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
      }
      await restoreAdminAcl()
    }
  })

  test('the location edit dialog shows the code clash instead of a generic failure', async ({ page, request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', WMS_CONFIG_FEATURES)
    const created: Array<{ path: string; id: string }> = []
    const create = async (path: string, data: Record<string, unknown>) => {
      const id = await createCrudFixture(request, adminToken, path, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        ...data,
      })
      created.push({ path, id })
      return id
    }
    const targetName = `TC-WMS-038 UI Target ${suffix}`
    const locationCode = `TCW38UI-${suffix}`

    try {
      const sourceId = await create('/api/wms/warehouses', { name: `TC-WMS-038 UI Source ${suffix}`, code: `TCW38US${suffix}` })
      const targetId = await create('/api/wms/warehouses', { name: targetName, code: `TCW38UT${suffix}` })
      const locationId = await create('/api/wms/locations', { warehouseId: sourceId, code: locationCode, type: 'bin' })
      await create('/api/wms/locations', { warehouseId: targetId, code: locationCode, type: 'bin' })

      await login(page, 'admin')
      await page.goto(`/backend/wms/locations?search=${encodeURIComponent(locationCode)}`)
      const searchInput = page.getByPlaceholder('Search locations')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(locationCode)
      const row = page.getByRole('row').filter({ hasText: `TC-WMS-038 UI Source ${suffix}` }).first()
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.getByRole('button').last().click()
      await page.getByRole('menuitem', { name: /Edit/i }).first().click()

      const dialog = page.getByRole('dialog').filter({ hasText: /Edit location/i }).first()
      await expect(dialog).toBeVisible({ timeout: 15_000 })
      const warehouseInput = dialog.getByLabel('Warehouse', { exact: false })
      await warehouseInput.click()
      await warehouseInput.fill(targetName)
      await page.getByRole('option', { name: targetName }).first().click()
      await expect(warehouseInput).toHaveValue(targetName)

      await dialog.getByRole('button', { name: /Save/i }).click()
      await expect(page.getByText('Location code already exists in this warehouse.').first()).toBeVisible({ timeout: 15_000 })
      expect((await readRecord(request, adminToken, '/api/wms/locations', locationId))?.warehouse_id).toBe(sourceId)
    } finally {
      for (const entry of [...created].reverse()) {
        await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
      }
      await restoreAdminAcl()
    }
  })
})
