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
import { waitForApiMutation } from '@open-mercato/core/helpers/integration/ui'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = {
  dependsOnModules: ['wms', 'audit_logs'],
}

type ListResponse = { items?: Array<Record<string, unknown>> }

async function isListed(request: APIRequestContext, token: string, path: string, id: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', `${path}?ids=${encodeURIComponent(id)}&page=1&pageSize=10`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<ListResponse>(response)
  return (body?.items ?? []).some((item) => item.id === id)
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
      await deleteGeneralEntityIfExists(request, adminToken, entry.path, entry.id)
    }
  }
  return { adminToken, suffix, create, cleanup }
}

test.describe('TC-WMS-044: Undoing a location or zone delete after its code was reused', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('the undo returns 409 and leaves the deleted record and the new owner of the code alone', async ({ request }) => {
    const { adminToken, suffix, create, cleanup } = await setupFixtures(request)

    try {
      const warehouseId = await create('/api/wms/warehouses', { name: `TC-WMS-044 ${suffix}`, code: `TCW44${suffix}` })
      const locationId = await create('/api/wms/locations', { warehouseId, code: `BIN-${suffix}`, type: 'bin' })
      const zoneId = await create('/api/wms/zones', { warehouseId, code: `ZONE-${suffix}`, name: `Zone ${suffix}` })

      const locationDelete = await apiRequest(request, 'DELETE', `/api/wms/locations?id=${locationId}`, { token: adminToken })
      expect(locationDelete.ok()).toBeTruthy()
      const locationOp = expectOperation(locationDelete, 'wms.locations.delete')
      const zoneDelete = await apiRequest(request, 'DELETE', `/api/wms/zones?id=${zoneId}`, { token: adminToken })
      expect(zoneDelete.ok()).toBeTruthy()
      const zoneOp = expectOperation(zoneDelete, 'wms.zones.delete')

      const reusedLocationId = await create('/api/wms/locations', { warehouseId, code: `BIN-${suffix}`, type: 'bin' })
      const reusedZoneId = await create('/api/wms/zones', { warehouseId, code: `ZONE-${suffix}`, name: `Zone ${suffix}` })

      const locationUndo = await undoByToken(request, adminToken, locationOp.undoToken)
      expect.soft(locationUndo.status()).toBe(409)
      expect.soft(await readJsonSafe<{ error?: string }>(locationUndo)).toMatchObject({
        error: 'Location code already exists in this warehouse.',
      })
      const zoneUndo = await undoByToken(request, adminToken, zoneOp.undoToken)
      expect.soft(zoneUndo.status()).toBe(409)
      expect.soft(await readJsonSafe<{ error?: string }>(zoneUndo)).toMatchObject({
        error: 'Zone code already exists in this warehouse.',
      })

      expect.soft(await isListed(request, adminToken, '/api/wms/locations', locationId)).toBe(false)
      expect.soft(await isListed(request, adminToken, '/api/wms/locations', reusedLocationId)).toBe(true)
      expect.soft(await isListed(request, adminToken, '/api/wms/zones', zoneId)).toBe(false)
      expect.soft(await isListed(request, adminToken, '/api/wms/zones', reusedZoneId)).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test('undo from the operation banner shows the code clash instead of a generic failure', async ({ page, request }) => {
    test.slow()
    const { adminToken, suffix, create, cleanup } = await setupFixtures(request)
    const locationCode = `TCW44UI-${suffix}`

    try {
      const warehouseId = await create('/api/wms/warehouses', { name: `TC-WMS-044 UI ${suffix}`, code: `TCW44U${suffix}` })
      const locationId = await create('/api/wms/locations', { warehouseId, code: locationCode, type: 'bin' })

      await login(page, 'admin')
      await page.goto(`/backend/wms/locations?search=${encodeURIComponent(locationCode)}`)
      const searchInput = page.getByPlaceholder('Search locations')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(locationCode)
      const row = page.getByRole('row').filter({ hasText: locationCode }).first()
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: /^Delete$/i }).click()
      const confirmDialog = page.getByRole('alertdialog').first()
      await expect(confirmDialog).toContainText(/Archive location/i)
      const deleteResponse = await waitForApiMutation(
        page,
        '/api/wms/locations',
        async () => {
          await confirmDialog.getByRole('button', { name: /^Confirm$/i }).click()
        },
        'DELETE',
        20_000,
      )
      expect(deleteResponse.ok()).toBeTruthy()

      await create('/api/wms/locations', { warehouseId, code: locationCode, type: 'bin' })

      const undoButton = page.getByRole('button', { name: /^Undo(?: last action)?$/ })
      await expect(undoButton).toBeVisible()
      const undoResponse = await waitForApiMutation(
        page,
        '/api/audit_logs/audit-logs/actions/undo',
        async () => {
          await undoButton.click()
        },
        'POST',
        20_000,
      )
      expect(undoResponse.status()).toBe(409)
      await expect(page.getByText('Location code already exists in this warehouse.').first()).toBeVisible({ timeout: 10_000 })
      expect(await isListed(request, adminToken, '/api/wms/locations', locationId)).toBe(false)
    } finally {
      await cleanup()
    }
  })
})
