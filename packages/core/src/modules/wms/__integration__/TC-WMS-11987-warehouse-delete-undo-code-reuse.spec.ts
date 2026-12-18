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

const WAREHOUSES_PATH = '/api/wms/warehouses'
const CODE_CLASH_MESSAGE = 'Warehouse code already exists in this organization.'

type ListResponse = { items?: Array<Record<string, unknown>> }

async function isListed(request: APIRequestContext, token: string, id: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', `${WAREHOUSES_PATH}?ids=${encodeURIComponent(id)}&page=1&pageSize=10`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<ListResponse>(response)
  return (body?.items ?? []).some((item) => item.id === id)
}

async function setupFixtures(request: APIRequestContext) {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenScope(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const created: string[] = []
  const createWarehouse = async (name: string, code: string) => {
    const response = await apiRequest(request, 'POST', WAREHOUSES_PATH, {
      token: adminToken,
      data: { organizationId: scope.organizationId, tenantId: scope.tenantId, name, code },
    })
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Failed POST ${WAREHOUSES_PATH}: ${response.status()}`)
    created.push(id)
    return id
  }
  const cleanup = async () => {
    for (const id of [...created].reverse()) {
      await deleteGeneralEntityIfExists(request, adminToken, WAREHOUSES_PATH, id)
    }
  }
  return { adminToken, suffix, createWarehouse, cleanup }
}

test.describe('TC-WMS-11987: Undoing a warehouse delete after its code was reused', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('the undo returns 409 and leaves the deleted warehouse and the new owner of the code alone', async ({ request }) => {
    const { adminToken, suffix, createWarehouse, cleanup } = await setupFixtures(request)
    const code = `TCW11987${suffix}`

    try {
      const warehouseId = await createWarehouse(`TC-WMS-11987 ${suffix}`, code)
      const deleteResponse = await apiRequest(request, 'DELETE', `${WAREHOUSES_PATH}?id=${warehouseId}`, { token: adminToken })
      expect(deleteResponse.ok()).toBeTruthy()
      const operation = expectOperation(deleteResponse, 'wms.warehouses.delete')

      const reusedWarehouseId = await createWarehouse(`TC-WMS-11987 reused ${suffix}`, code)

      const undoResponse = await undoByToken(request, adminToken, operation.undoToken)
      expect.soft(undoResponse.status()).toBe(409)
      expect.soft(await readJsonSafe<{ error?: string }>(undoResponse)).toMatchObject({ error: CODE_CLASH_MESSAGE })

      expect.soft(await isListed(request, adminToken, warehouseId)).toBe(false)
      expect.soft(await isListed(request, adminToken, reusedWarehouseId)).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test('undo from the operation banner shows the code clash instead of a generic failure', async ({ page, request }) => {
    test.slow()
    const { adminToken, suffix, createWarehouse, cleanup } = await setupFixtures(request)
    const name = `TC-WMS-11987 UI ${suffix}`
    const code = `TCW11987U${suffix}`

    try {
      const warehouseId = await createWarehouse(name, code)

      await login(page, 'admin')
      await page.goto(`/backend/wms/warehouses?search=${encodeURIComponent(name)}`)
      const searchInput = page.getByPlaceholder('Search warehouses')
      await expect(searchInput).toBeVisible({ timeout: 15_000 })
      await searchInput.fill(name)
      const row = page.getByRole('row').filter({ hasText: name }).first()
      await expect(row).toBeVisible({ timeout: 15_000 })
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: /^Delete$/i }).click()
      const confirmDialog = page.getByRole('alertdialog').first()
      await expect(confirmDialog).toContainText(/Archive warehouse/i)
      const deleteResponse = await waitForApiMutation(
        page,
        WAREHOUSES_PATH,
        async () => {
          await confirmDialog.getByRole('button', { name: /^Confirm$/i }).click()
        },
        'DELETE',
        20_000,
      )
      expect(deleteResponse.ok()).toBeTruthy()

      await createWarehouse(`TC-WMS-11987 UI reused ${suffix}`, code)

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
      await expect(page.getByText(CODE_CLASH_MESSAGE).first()).toBeVisible({ timeout: 10_000 })
      expect(await isListed(request, adminToken, warehouseId)).toBe(false)
    } finally {
      await cleanup()
    }
  })
})
