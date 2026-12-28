import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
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
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  selectLocationComboboxOption,
  submitInventoryDialog,
  waitForWmsMutationAccess,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type PutawayTaskRow = {
  id?: string
  status?: string | null
  assigned_to?: string | null
  target_location_id?: string | null
}

async function fetchTaskStatus(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  taskId: string,
): Promise<PutawayTaskRow | null> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/wms/putaway-tasks?ids=${encodeURIComponent(taskId)}&page=1&pageSize=1`,
    { token },
  )
  expect(response.ok(), `GET putaway-tasks failed: ${response.status()}`).toBe(true)
  const body = await readJsonSafe<{ items?: PutawayTaskRow[] }>(response)
  return body?.items?.[0] ?? null
}

/**
 * TC-WMS-10082: Putaway RBAC consistency across routes, commands, scan putaway, and UI.
 * - `wms.manage_putaway` (lead, without `wms.adjust_inventory`) can assign, start, and complete any task in org scope.
 * - `wms.adjust_inventory` (operator, without `wms.manage_putaway`) can start and complete only own assigned tasks;
 *   gets 403 on unassigned tasks, other users' tasks, and management actions (assign/cancel).
 * - `wms.view`-only user gets 403 before record lookup on both real and random UUIDs (no 403 vs 404 oracle).
 * - Cross-org and cross-tenant isolation hold on start/complete/scan putaway.
 */
test.describe('TC-WMS-10082: WMS putaway RBAC', () => {
  test('enforces putaway start/complete/scan RBAC and tenant/org isolation across API and UI', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)
    const stagingCode = `STG-${suffix}`
    const binCode = `BIN-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_putaway',
      'wms.receive_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binId: string | null = null
    let profileId: string | null = null
    let leadActor: ScopedActor | null = null
    let operatorActor: ScopedActor | null = null
    let viewOnlyActor: ScopedActor | null = null
    let otherOrgId: string | null = null
    let otherOrgRoleId: string | null = null
    let otherOrgUserId: string | null = null
    const createdTaskIds: string[] = []

    const createTask = async (variantId: string, assignedTo: string | null, quantity: number) => {
      const taskId = await createCrudFixture(request, adminToken, '/api/wms/putaway-tasks', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        sourceLocationId: stagingId,
        catalogVariantId: variantId,
        quantity,
      })
      createdTaskIds.push(taskId)
      if (assignedTo) {
        await postAction(request, adminToken, `/api/wms/putaway-tasks/${taskId}/assign`, {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          assignedTo,
        })
      }
      return taskId
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `Putaway RBAC ${suffix}`,
        sku: `PRBAC-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `Putaway RBAC Variant ${suffix}`,
        sku: `PRBAC-V-${suffix}`,
        isDefault: true,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `Putaway RBAC WH ${suffix}`,
        code: `PRB${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: stagingCode,
        type: 'staging',
        capacityUnits: 500,
        isActive: true,
      })
      binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: binCode,
        type: 'bin',
        capacityUnits: 500,
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })

      // Seed enough staging stock for all putaway tasks (10 units across tasks).
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId: stagingId,
        catalogVariantId: variantId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      // Narrow roles matching issue #10082
      leadActor = await createMinimalRoleUser(request, {
        label: `wms-lead-${suffix}`,
        features: ['wms.view', 'wms.manage_putaway'],
      })
      operatorActor = await createMinimalRoleUser(request, {
        label: `wms-op-${suffix}`,
        features: ['wms.view', 'wms.adjust_inventory'],
      })
      viewOnlyActor = await createMinimalRoleUser(request, {
        label: `wms-view-${suffix}`,
        features: ['wms.view'],
      })

      // Sibling-organization lead (scoped strictly to otherOrgId) for cross-org isolation checks
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `Putaway RBAC Other Org ${suffix}`,
        tenantId: scope.tenantId,
      })
      otherOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-wms-other-org-lead-${suffix}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: otherOrgRoleId,
        features: ['wms.view', 'wms.manage_putaway', 'wms.adjust_inventory'],
        organizations: [otherOrgId],
      })
      const otherOrgEmail = `qa-wms-other-org-${suffix}@acme.com`
      const otherOrgPassword = `QaPass!${suffix}`
      otherOrgUserId = await createUserFixture(request, superadminToken, {
        email: otherOrgEmail,
        password: otherOrgPassword,
        organizationId: otherOrgId,
        roles: [otherOrgRoleId],
        name: `QA Other Org Lead ${suffix}`,
      })
      const otherOrgToken = await getAuthToken(request, otherOrgEmail, otherOrgPassword)

      // Tasks for API assertions
      const leadApiTaskId = await createTask(variantId, null, 1)
      const leadScanTaskId = await createTask(variantId, scope.userId, 1)
      const opOwnApiTaskId = await createTask(variantId, operatorActor.userId, 1)
      const opOwnScanTaskId = await createTask(variantId, operatorActor.userId, 1)
      const otherAssignedTaskId = await createTask(variantId, scope.userId, 1)
      const unassignedTaskId = await createTask(variantId, null, 1)

      // 1. View-only actor: 403 before record lookup on both real and random UUIDs (no 403 vs 404 oracle)
      const randomTaskId = randomUUID()
      for (const candidateId of [unassignedTaskId, randomTaskId]) {
        const startRes = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${candidateId}/start`, {
          token: viewOnlyActor.token,
          data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
        })
        expect(startRes.status(), `view-only start ${candidateId}`).toBe(403)

        const completeRes = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${candidateId}/complete`, {
          token: viewOnlyActor.token,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            confirmedQuantity: 1,
            targetLocationId: binId,
            performedBy: viewOnlyActor.userId,
          },
        })
        expect(completeRes.status(), `view-only complete ${candidateId}`).toBe(403)

        const scanRes = await apiRequest(request, 'POST', '/api/wms/scan/putaway', {
          token: viewOnlyActor.token,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            taskId: candidateId,
            targetLocationCode: binCode,
            confirmedQuantity: 1,
            performedBy: viewOnlyActor.userId,
          },
        })
        expect(scanRes.status(), `view-only scan/putaway ${candidateId}`).toBe(403)
      }

      // 2. Lead (`wms.manage_putaway` ONLY, no `wms.adjust_inventory`): full cycle on unassigned + other user's task + scan/putaway
      const leadStart = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${leadApiTaskId}/start`, {
        token: leadActor.token,
        data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
      })
      expect(leadStart.status(), 'lead start unassigned task').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, leadApiTaskId))?.status).toBe('in_progress')

      const leadComplete = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${leadApiTaskId}/complete`, {
        token: leadActor.token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          confirmedQuantity: 1,
          targetLocationId: binId,
          performedBy: leadActor.userId,
        },
      })
      expect(leadComplete.status(), 'lead complete unassigned task without adjust_inventory').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, leadApiTaskId))?.status).toBe('done')

      const leadScanComplete = await apiRequest(request, 'POST', '/api/wms/scan/putaway', {
        token: leadActor.token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          taskId: leadScanTaskId,
          targetLocationCode: binCode,
          confirmedQuantity: 1,
          performedBy: leadActor.userId,
        },
      })
      expect(leadScanComplete.status(), 'lead scan/putaway on other user task without adjust_inventory').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, leadScanTaskId))?.status).toBe('done')

      // 3. Operator (`wms.adjust_inventory` ONLY, no `wms.manage_putaway`):
      //    - CAN start and complete own task (and via scan/putaway)
      const opStartOwn = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${opOwnApiTaskId}/start`, {
        token: operatorActor.token,
        data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
      })
      expect(opStartOwn.status(), 'operator start own task').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, opOwnApiTaskId))?.status).toBe('in_progress')

      const opCompleteOwn = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${opOwnApiTaskId}/complete`, {
        token: operatorActor.token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          confirmedQuantity: 1,
          targetLocationId: binId,
          performedBy: operatorActor.userId,
        },
      })
      expect(opCompleteOwn.status(), 'operator complete own started task').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, opOwnApiTaskId))?.status).toBe('done')

      const opScanOwn = await apiRequest(request, 'POST', '/api/wms/scan/putaway', {
        token: operatorActor.token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          taskId: opOwnScanTaskId,
          targetLocationCode: binCode,
          confirmedQuantity: 1,
          performedBy: operatorActor.userId,
        },
      })
      expect(opScanOwn.status(), 'operator scan/putaway own task').toBe(200)
      expect((await fetchTaskStatus(request, adminToken, opOwnScanTaskId))?.status).toBe('done')

      //    - CANNOT start or complete unassigned or other user's task (403)
      for (const forbiddenTaskId of [unassignedTaskId, otherAssignedTaskId]) {
        const opStartDenied = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${forbiddenTaskId}/start`, {
          token: operatorActor.token,
          data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
        })
        expect(opStartDenied.status(), `operator start forbidden task ${forbiddenTaskId}`).toBe(403)

        const opCompleteDenied = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${forbiddenTaskId}/complete`, {
          token: operatorActor.token,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            confirmedQuantity: 1,
            targetLocationId: binId,
            performedBy: operatorActor.userId,
          },
        })
        expect(opCompleteDenied.status(), `operator complete forbidden task ${forbiddenTaskId}`).toBe(403)

        const opScanDenied = await apiRequest(request, 'POST', '/api/wms/scan/putaway', {
          token: operatorActor.token,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            taskId: forbiddenTaskId,
            targetLocationCode: binCode,
            confirmedQuantity: 1,
            performedBy: operatorActor.userId,
          },
        })
        expect(opScanDenied.status(), `operator scan/putaway forbidden task ${forbiddenTaskId}`).toBe(403)
      }

      //    - CANNOT assign or cancel tasks (403)
      const opAssignDenied = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${unassignedTaskId}/assign`, {
        token: operatorActor.token,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          assignedTo: operatorActor.userId,
        },
      })
      expect(opAssignDenied.status(), 'operator assign denied').toBe(403)

      const opCancelDenied = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${otherAssignedTaskId}/cancel`, {
        token: operatorActor.token,
        data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
      })
      expect(opCancelDenied.status(), 'operator cancel denied').toBe(403)

      // 4. Cross-organization and cross-tenant isolation
      const crossOrgDefaultStart = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${unassignedTaskId}/start`, {
        token: otherOrgToken,
        data: { organizationId: otherOrgId, tenantId: scope.tenantId },
      })
      expect(crossOrgDefaultStart.status(), 'other-org lead cannot start home-org task under own org').toBe(404)

      const crossOrgExplicitStart = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${unassignedTaskId}/start`, {
        token: otherOrgToken,
        data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
      })
      expect(crossOrgExplicitStart.status(), 'other-org lead targeting home-org rejected with 403').toBe(403)

      const crossOrgComplete = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${unassignedTaskId}/complete`, {
        token: otherOrgToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          confirmedQuantity: 1,
          targetLocationId: binId,
          performedBy: otherOrgUserId,
        },
      })
      expect(crossOrgComplete.status(), 'other-org lead complete targeting home-org rejected with 403').toBe(403)

      const foreignTenantStart = await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${unassignedTaskId}/start`, {
        token: leadActor.token,
        data: { organizationId: scope.organizationId, tenantId: randomUUID() },
      })
      expect(foreignTenantStart.status(), 'foreign tenantId rejected with 403').toBe(403)

      // 5. UI verification: Lead (`wms.manage_putaway` only) sees Start + Complete and completes via dialog
      const leadUiTaskId = await createTask(variantId, null, 2)
      const opUiOwnTaskId = await createTask(variantId, operatorActor.userId, 2)

      await leadActor.openSession(page, { locale: 'en' })
      await ensureEnglishLocale(page)
      const leadAccessPromise = waitForWmsMutationAccess(page)
      await page.goto('/backend/wms/putaway', { waitUntil: 'domcontentloaded' })
      await leadAccessPromise
      await expect(page.getByRole('heading', { level: 1, name: /Putaway/i })).toBeVisible({ timeout: 20_000 })

      const leadRow = page
        .getByRole('row')
        .filter({ hasText: stagingCode })
        .filter({ has: page.getByRole('cell', { name: 'Unassigned', exact: true }) })
        .filter({ has: page.getByRole('cell', { name: '2', exact: true }) })
        .first()
      await expect(leadRow).toBeVisible({ timeout: 20_000 })
      await leadRow.getByRole('button', { name: 'Open actions' }).click()
      await expect(page.getByRole('menuitem', { name: 'Start', exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Complete', exact: true })).toBeVisible()
      const leadStartRespPromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/api/wms/putaway-tasks/${leadUiTaskId}/start`),
        { timeout: 15_000 },
      )
      await page.getByRole('menuitem', { name: 'Start', exact: true }).click()
      expect((await leadStartRespPromise).status()).toBe(200)
      await expect(leadRow).toContainText(/In progress/i, { timeout: 15_000 })

      await leadRow.getByRole('button', { name: 'Open actions' }).click()
      await expect(page.getByRole('menuitem', { name: 'Complete', exact: true })).toBeVisible()
      await page.getByRole('menuitem', { name: 'Complete', exact: true }).click()
      const leadDialog = page.getByRole('dialog', { name: /Complete putaway/i })
      await expect(leadDialog).toBeVisible({ timeout: 10_000 })
      await selectLocationComboboxOption(page, leadDialog, 'Select destination location', binCode)
      const leadCompleteResp = await submitInventoryDialog(page, leadDialog, {
        submitTestId: 'complete-putaway-submit',
        apiPath: `/api/wms/putaway-tasks/${leadUiTaskId}/complete`,
      })
      expect(leadCompleteResp.status()).toBe(200)
      await expect(leadDialog).toBeHidden({ timeout: 10_000 })
      expect((await fetchTaskStatus(request, adminToken, leadUiTaskId))?.status).toBe('done')

      // 6. UI verification: Operator (`wms.adjust_inventory` only) sees Start + Complete on own task,
      //    no actions on unassigned/other tasks, and can Start then Complete own task in the UI.
      await operatorActor.openSession(page, { locale: 'en' })
      await ensureEnglishLocale(page)
      const opAccessPromise = waitForWmsMutationAccess(page)
      await page.goto('/backend/wms/putaway', { waitUntil: 'domcontentloaded' })
      await opAccessPromise
      await expect(page.getByRole('heading', { level: 1, name: /Putaway/i })).toBeVisible({ timeout: 20_000 })

      const unassignedRow = page
        .getByRole('row')
        .filter({ hasText: stagingCode })
        .filter({ hasText: 'Unassigned' })
        .first()
      await expect(unassignedRow).toBeVisible({ timeout: 20_000 })
      await expect(unassignedRow.getByRole('button', { name: 'Open actions' })).toHaveCount(0)

      const otherUserRow = page
        .getByRole('row')
        .filter({ hasText: stagingCode })
        .filter({ hasText: scope.userId.slice(0, 8) })
        .first()
      await expect(otherUserRow).toBeVisible({ timeout: 20_000 })
      await expect(otherUserRow.getByRole('button', { name: 'Open actions' })).toHaveCount(0)

      const ownRow = page
        .getByRole('row')
        .filter({ hasText: stagingCode })
        .filter({ hasText: 'Me' })
        .first()
      await expect(ownRow).toBeVisible({ timeout: 20_000 })
      await ownRow.getByRole('button', { name: 'Open actions' }).click()
      await expect(page.getByRole('menuitem', { name: 'Start', exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Complete', exact: true })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Assign…', exact: true })).toHaveCount(0)
      await expect(page.getByRole('menuitem', { name: 'Cancel', exact: true })).toHaveCount(0)

      const opStartRespPromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/api/wms/putaway-tasks/${opUiOwnTaskId}/start`),
        { timeout: 15_000 },
      )
      await page.getByRole('menuitem', { name: 'Start', exact: true }).click()
      expect((await opStartRespPromise).status()).toBe(200)
      await expect(ownRow).toContainText(/In progress/i, { timeout: 15_000 })

      await ownRow.getByRole('button', { name: 'Open actions' }).click()
      await expect(page.getByRole('menuitem', { name: 'Start', exact: true })).toHaveCount(0)
      await expect(page.getByRole('menuitem', { name: 'Complete', exact: true })).toBeVisible()
      await page.getByRole('menuitem', { name: 'Complete', exact: true }).click()

      const opDialog = page.getByRole('dialog', { name: /Complete putaway/i })
      await expect(opDialog).toBeVisible({ timeout: 10_000 })
      await selectLocationComboboxOption(page, opDialog, 'Select destination location', binCode)
      const opCompleteResp = await submitInventoryDialog(page, opDialog, {
        submitTestId: 'complete-putaway-submit',
        apiPath: `/api/wms/putaway-tasks/${opUiOwnTaskId}/complete`,
      })
      expect(opCompleteResp.status()).toBe(200)
      await expect(opDialog).toBeHidden({ timeout: 10_000 })
      expect((await fetchTaskStatus(request, adminToken, opUiOwnTaskId))?.status).toBe('done')
    } finally {
      for (const taskId of createdTaskIds) {
        await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${taskId}/cancel`, {
          token: adminToken,
          data: { organizationId: scope.organizationId, tenantId: scope.tenantId },
        }).catch(() => undefined)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/putaway-tasks', taskId)
      }
      await deleteUserIfExists(request, superadminToken, otherOrgUserId)
      await deleteRoleIfExists(request, superadminToken, otherOrgRoleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId)
      if (viewOnlyActor) await viewOnlyActor.cleanup()
      if (operatorActor) await operatorActor.cleanup()
      if (leadActor) await leadActor.cleanup()
      if (profileId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      if (binId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
      if (stagingId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
      if (warehouseId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      if (productId) await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
