import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'
import { ensureEnglishLocale } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type PutawayTaskListResponse = {
  items?: Array<{ id?: string; assigned_to?: string | null }>
}

test.describe('TC-WMS-PUTAWAY-ASSIGN-002: putaway assignee must be a user of the tenant', () => {
  test('rejects an unknown assignee on create and assign, keeps the task unassigned, and accepts tenant users', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const employeeUserId = getTokenScope(await getAuthToken(request, 'employee')).userId
    const suffix = randomUUID().slice(0, 8)
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_putaway',
      'wms.receive_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let catalogVariantId: string | null = null
    let stocked = false
    let taskId: string | null = null
    const strayTaskIds: string[] = []

    const readAssignee = async () => {
      const response = await apiRequest(
        request,
        'GET',
        `/api/wms/putaway-tasks?ids=${encodeURIComponent(taskId!)}&page=1&pageSize=1`,
        { token: adminToken },
      )
      expect(response.ok()).toBeTruthy()
      const body = await readJsonSafe<PutawayTaskListResponse>(response)
      return body?.items?.[0]?.assigned_to ?? null
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `WMS Assign ${suffix}`,
        sku: `WASG-${suffix}`,
      })
      catalogVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `WMS Assign Variant ${suffix}`,
        sku: `WASGV-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `WMS Assign WH ${suffix}`,
        code: `WAS${suffix}`,
        isActive: true,
      })
      stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `STG-${suffix}`,
        type: 'staging',
        isActive: true,
      })
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: stagingId,
        catalogVariantId,
        quantity: 1,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      stocked = true
      for (const createPath of ['/api/wms/putaway-tasks', '/api/wms/putaway-tasks/create-from-balance']) {
        const refused = await apiRequest(request, 'POST', createPath, {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            sourceLocationId: stagingId,
            targetLocationId: stagingId,
            catalogVariantId,
            quantity: 1,
            assignedTo: randomUUID(),
          },
        })
        const refusedBody = await readJsonSafe<{ error?: string; id?: string; taskId?: string }>(refused)
        const strayTaskId = refusedBody?.id ?? refusedBody?.taskId
        if (strayTaskId) strayTaskIds.push(strayTaskId)
        expect(refused.status(), createPath).toBe(400)
        expect(refusedBody).toMatchObject({ error: 'putaway_assignee_not_found' })
      }
      taskId = await createCrudFixture(request, adminToken, '/api/wms/putaway-tasks', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        sourceLocationId: stagingId,
        catalogVariantId,
        quantity: 1,
      })

      const assignPath = `/api/wms/putaway-tasks/${taskId}/assign`
      const rejected = await apiRequest(request, 'POST', assignPath, {
        token: adminToken,
        data: { organizationId: scope.organizationId, tenantId: scope.tenantId, assignedTo: randomUUID() },
      })
      expect(rejected.status()).toBe(400)
      expect(await readJsonSafe<{ error?: string }>(rejected)).toMatchObject({ error: 'putaway_assignee_not_found' })
      expect(await readAssignee()).toBeNull()

      for (const assignedTo of [employeeUserId, scope.userId]) {
        const accepted = await apiRequest(request, 'POST', assignPath, {
          token: adminToken,
          data: { organizationId: scope.organizationId, tenantId: scope.tenantId, assignedTo },
        })
        expect(accepted.status()).toBe(200)
        expect(await readAssignee()).toBe(assignedTo)
      }
    } finally {
      for (const createdTaskId of [...strayTaskIds, ...(taskId ? [taskId] : [])]) {
        await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${createdTaskId}/cancel`, {
          token: adminToken,
          data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
        }).catch(() => undefined)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/putaway-tasks', createdTaskId)
      }
      if (stocked && warehouseId && stagingId && catalogVariantId) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId: stagingId,
            catalogVariantId,
            delta: -1,
            reason: 'Test cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      if (stagingId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
      if (warehouseId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      if (productId) await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })

  test('shows a translated message when the server rejects the assignee', async ({ page }) => {
    const taskId = randomUUID()
    const currentUserId = randomUUID()
    const tasksPath = '/api/wms/putaway-tasks'
    const assignPath = `${tasksPath}/${taskId}/assign`

    await login(page, 'superadmin')
    await ensureEnglishLocale(page)
    await page.route((url) => url.pathname === '/api/auth/feature-check', (route) => {
      const body = route.request().postDataJSON() as { features?: string[] } | null
      if (!body?.features?.includes('wms.manage_putaway')) return route.fallback()
      return route.fulfill({ json: { ok: false, granted: ['wms.manage_putaway'], userId: currentUserId } })
    })
    await page.route((url) => url.pathname === tasksPath, (route) => route.fulfill({
      json: {
        items: [{ id: taskId, status: 'open', assigned_to: null, updated_at: '2026-12-18T09:00:00.000Z', quantity: 1 }],
        total: 1,
        totalPages: 1,
      },
    }))
    await page.route((url) => url.pathname === '/api/auth/users', (route) => route.fulfill({
      status: 403,
      json: { error: 'Forbidden', requiredFeatures: ['auth.users.list'] },
    }))
    await page.route((url) => url.pathname === assignPath, (route) => route.fulfill({
      status: 400,
      json: { error: 'putaway_assignee_not_found' },
    }))

    await page.goto('/backend/wms/putaway')
    await page.getByRole('row').nth(1).getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Assign…', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Assign putaway task' })
    await expect(dialog.getByText('Me', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: /^Assign/ }).click()

    await expect(
      page.getByText('The selected assignee is not a user in this tenant. Choose another assignee.'),
    ).toBeVisible()
    await expect(page.getByText('putaway_assignee_not_found')).toHaveCount(0)
  })
})
