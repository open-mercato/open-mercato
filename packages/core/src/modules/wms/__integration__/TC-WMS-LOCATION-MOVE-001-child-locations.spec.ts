import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

type ListResponse = { items?: Array<Record<string, unknown>> }

const CHILDREN_MESSAGE = 'This location still has child locations. Move or delete them before moving this location to another warehouse.'

async function readLocation(request: APIRequestContext, token: string, id: string): Promise<Record<string, unknown> | null> {
  const response = await apiRequest(request, 'GET', `/api/wms/locations?ids=${encodeURIComponent(id)}&page=1&pageSize=10`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<ListResponse>(response)
  return (body?.items ?? []).find((item) => item.id === id) ?? null
}

async function setupFixtures(request: APIRequestContext) {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenScope(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const created: Array<{ path: string; id: string }> = []
  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, {
      token: adminToken,
      data: { organizationId: scope.organizationId, tenantId: scope.tenantId, ...data },
    })
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Failed POST ${path}: ${response.status()}`)
    created.push({ path, id })
    return id
  }
  const cleanup = async () => {
    for (const entry of [...created].reverse()) {
      await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id).catch(() => undefined)
    }
  }
  return { adminToken, suffix, create, cleanup }
}

test.describe('TC-WMS-LOCATION-MOVE-001: A location with child locations cannot move to another warehouse', () => {
  test('the move is refused with 409 while a child is active and allowed once the child is deleted', async ({ request }) => {
    const { adminToken, suffix, create, cleanup } = await setupFixtures(request)

    try {
      const sourceId = await create('/api/wms/warehouses', { name: `TC-WMS-LM-001 Source ${suffix}`, code: `TCWLMS${suffix}` })
      const targetId = await create('/api/wms/warehouses', { name: `TC-WMS-LM-001 Target ${suffix}`, code: `TCWLMT${suffix}` })
      const rackId = await create('/api/wms/locations', { warehouseId: sourceId, code: `RACK-${suffix}`, type: 'rack' })
      const binId = await create('/api/wms/locations', { warehouseId: sourceId, parentId: rackId, code: `BIN-${suffix}`, type: 'bin' })

      const refused = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: rackId, warehouseId: targetId },
      })
      expect.soft(refused.status()).toBe(409)
      expect.soft(await readJsonSafe<{ error?: string; code?: string }>(refused)).toMatchObject({
        error: CHILDREN_MESSAGE,
        code: 'location_has_children',
      })
      expect.soft((await readLocation(request, adminToken, rackId))?.warehouse_id).toBe(sourceId)
      const bin = await readLocation(request, adminToken, binId)
      expect.soft(bin?.warehouse_id).toBe(sourceId)
      expect.soft(bin?.parent_id).toBe(rackId)

      const deleted = await apiRequest(request, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(binId)}`, { token: adminToken })
      expect(deleted.status()).toBe(200)

      const moved = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: rackId, warehouseId: targetId },
      })
      expect(moved.status()).toBe(200)
      expect((await readLocation(request, adminToken, rackId))?.warehouse_id).toBe(targetId)
    } finally {
      await cleanup()
    }
  })

  test('the location edit dialog shows why the move was refused', async ({ page, request }) => {
    test.slow()
    const { adminToken, suffix, create, cleanup } = await setupFixtures(request)
    const sourceName = `TC-WMS-LM-001 UI Source ${suffix}`
    const targetName = `TC-WMS-LM-001 UI Target ${suffix}`
    const rackCode = `TCWLMUI-${suffix}`

    try {
      const sourceId = await create('/api/wms/warehouses', { name: sourceName, code: `TCWLMUS${suffix}` })
      await create('/api/wms/warehouses', { name: targetName, code: `TCWLMUT${suffix}` })
      const rackId = await create('/api/wms/locations', { warehouseId: sourceId, code: rackCode, type: 'rack' })
      await create('/api/wms/locations', { warehouseId: sourceId, parentId: rackId, code: `${rackCode}-A`, type: 'bin' })

      await login(page, 'admin')
      await page.goto(`/backend/wms/locations?search=${encodeURIComponent(rackCode)}`)
      const searchInput = page.getByPlaceholder('Search locations')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(rackCode)
      const row = page.getByRole('row').filter({ hasText: sourceName }).filter({ hasText: /rack/i }).first()
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: /Edit/i }).first().click()

      const dialog = page.getByRole('dialog').filter({ hasText: /Edit location/i }).first()
      await expect(dialog).toBeVisible({ timeout: 15_000 })
      const warehouseInput = dialog.getByLabel('Warehouse', { exact: false })
      await warehouseInput.click()
      await warehouseInput.fill(targetName)
      await page.getByRole('option', { name: targetName }).first().click()
      await expect(warehouseInput).toHaveValue(targetName)

      await dialog.getByRole('button', { name: /Save/i }).click()
      await expect(page.getByText(CHILDREN_MESSAGE).first()).toBeVisible({ timeout: 15_000 })
      expect((await readLocation(request, adminToken, rackId))?.warehouse_id).toBe(sourceId)
    } finally {
      await cleanup()
    }
  })
})
