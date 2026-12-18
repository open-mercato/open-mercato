import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchBalance,
  fetchMovements,
  fetchReservations,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  inventoryConsoleSection,
  openInventoryConsoleRowAction,
  WMS_INVENTORY_ROW_ACTION_LABELS,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'auth', 'directory'],
}

test.describe('TC-WMS-019: Cycle count and reservation allocation', () => {
  test('should reconcile on-hand quantity and write a cycle-count movement', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-019 Cycle ${suffix}`,
        sku: `TCW19-C-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-019 Cycle Variant ${suffix}`,
        sku: `TCW19-CV-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-019 Cycle Warehouse ${suffix}`,
        code: `TCW19CW${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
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

      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: 5,
        reason: 'Seed count baseline',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      const cycleReferenceId = randomUUID()
      const cycleResult = await postAction<{
        adjustmentDelta?: string | null
        movementId?: string | null
      }>(request, adminToken, '/api/wms/inventory/cycle-count', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        countedQuantity: 3,
        reason: 'Cycle count shrinkage',
        referenceId: cycleReferenceId,
        performedBy: scope.userId,
      })

      expect(cycleResult.adjustmentDelta).toBe('-2')
      expect(cycleResult.movementId).toBeTruthy()

      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(balance).toBeTruthy()
      expect(toNumber(balance?.quantity_on_hand)).toBe(3)
      expect(toNumber(balance?.quantity_reserved)).toBe(0)
      expect(toNumber(balance?.quantity_allocated)).toBe(0)
      expect(balance?.quantity_available).toBe(3)

      const movements = await fetchMovements(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
        referenceId: cycleReferenceId,
        type: 'cycle_count',
      })
      expect(movements).toHaveLength(1)
      expect(movements[0]?.location_to_id).toBe(locationId)
      expect(toNumber(movements[0]?.quantity)).toBe(-2)
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })

  test('should allocate from the reservations list and move quantity from reserved to allocated', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.manage_reservations',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    const reservationIds: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-019 Allocate ${suffix}`,
        sku: `TCW19-A-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-019 Allocate Variant ${suffix}`,
        sku: `TCW19-AV-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-019 Allocate Warehouse ${suffix}`,
        code: `TCW19AW${suffix}`,
        city: 'Poznan',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `PICK-${suffix}`,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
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

      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: 5,
        reason: 'Seed allocatable stock',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      const orderId = randomUUID()
      const reserveResult = await postAction<{ reservationId?: string | null }>(
        request,
        adminToken,
        '/api/wms/inventory/reserve',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          catalogVariantId: variantId,
          quantity: 3,
          sourceType: 'order',
          sourceId: orderId,
          reason: 'Reserve for allocation test',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        },
      )

      const reservationId = reserveResult.reservationId ?? null
      expect(reservationId).toBeTruthy()

      reservationIds.push(expectId(reservationId, 'Missing primary reservation'))
      const otherVariantSku = `TCW19-SECOND-${suffix}`
      const otherVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-019 Second Variant ${suffix}`,
        sku: otherVariantSku,
      })
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        ...scope, warehouseId, locationId, catalogVariantId: otherVariantId,
        delta: 1, reason: 'Seed stock for the unallocated row',
        referenceType: 'manual', referenceId: randomUUID(), performedBy: scope.userId,
      })
      const otherReservation = await postAction<{ reservationId?: string }>(
        request, adminToken, '/api/wms/inventory/reserve',
        { ...scope, warehouseId, catalogVariantId: otherVariantId, quantity: 1, sourceType: 'order', sourceId: orderId },
      )
      reservationIds.push(expectId(otherReservation.reservationId, 'Missing second reservation'))

      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      const filters = new URLSearchParams({ warehouseId })
      await page.goto(`/backend/wms/reservations?${filters}`, { waitUntil: 'domcontentloaded' })

      const variantSku = `TCW19-AV-${suffix}`
      const section = inventoryConsoleSection(page, 'reservations')
      const row = section.getByRole('row').filter({ hasText: variantSku })
      await expect(row.getByText('Active', { exact: true })).toBeVisible()
      const [allocationResponse] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/wms/inventory/allocate' && response.request().method() === 'POST',
        ),
        openInventoryConsoleRowAction(page, 'reservations', variantSku, /^Allocate$/, { search: false }),
      ])
      expect(allocationResponse.ok()).toBe(true)

      await expect(row.getByText('Allocated', { exact: true })).toBeVisible()
      await row.getByRole('button', { name: WMS_INVENTORY_ROW_ACTION_LABELS.openActions }).press('Enter')
      const actions = page.getByRole('menu')
      await expect(actions.getByRole('menuitem', { name: 'Release', exact: true })).toBeVisible()
      await expect(actions.getByRole('menuitem', { name: 'Allocate', exact: true })).toHaveCount(0)
      await test.info().attach('allocated-reservation-actions', {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
      await page.keyboard.press('Escape')
      const otherRow = section.getByRole('row').filter({ hasText: otherVariantSku })
      await expect(otherRow.getByText('Active', { exact: true })).toBeVisible()
      await otherRow.getByRole('button', { name: WMS_INVENTORY_ROW_ACTION_LABELS.openActions }).press('Enter')
      await expect(actions.getByRole('menuitem', { name: 'Allocate', exact: true })).toBeVisible()
      await page.keyboard.press('Escape')

      const reservations = await fetchReservations(request, adminToken, {
        warehouseId,
        catalogVariantId: variantId,
        sourceType: 'order',
        sourceId: orderId,
      })
      expect(reservations).toHaveLength(1)
      expect(reservations[0]?.status).toBe('active')
      expect(reservations[0]?.allocation_state).toBe('allocated')
      expect(reservations[0]).not.toHaveProperty('metadata')

      const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(balance).toBeTruthy()
      expect(toNumber(balance?.quantity_on_hand)).toBe(5)
      expect(toNumber(balance?.quantity_reserved)).toBe(0)
      expect(toNumber(balance?.quantity_allocated)).toBe(3)
      expect(balance?.quantity_available).toBe(2)

      await page.goto(`/backend/wms/inventory?${filters}`, { waitUntil: 'domcontentloaded' })
      const inventoryRows = inventoryConsoleSection(page, 'reservations').getByRole('row')
      await expect(inventoryRows.filter({ hasText: variantSku }).getByText('Allocated', { exact: true })).toBeVisible()
      await expect(inventoryRows.filter({ hasText: otherVariantSku }).getByText('Active', { exact: true })).toBeVisible()
    } finally {
      try {
        for (const id of reservationIds) {
          await postAction(request, adminToken, '/api/wms/inventory/release', {
            ...scope, reservationId: id, reason: 'TC-WMS-019 browser fixture cleanup',
          })
        }
      } finally {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
        await restoreAdminAcl()
      }
    }
  })

  test('should enrich only reservations in the selected organization', async ({ request }) => {
    const actor = await createMultiOrgAdmin(request, {
      label: 'wms-reservation-scope',
      features: [
        'catalog.products.view', 'catalog.products.manage', 'catalog.variants.manage', 'wms.view',
        'wms.manage_warehouses', 'wms.manage_locations', 'wms.manage_inventory',
        'wms.manage_reservations', 'wms.adjust_inventory',
      ],
    })
    const cleanup: Array<() => Promise<void>> = [actor.cleanup]
    const sourceId = randomUUID()
    const endpoint = '/api/wms/inventory/reservations'
    const listPath = `${endpoint}?sourceType=order&sourceId=${sourceId}`
    const scopedRequest = (organizationId: string, method: string, path: string, data?: unknown) =>
      apiRequestWithSelectedOrg(request, method, path, { token: actor.token, selectedOrgId: organizationId, data })

    async function createReservation(organizationId: string, allocated: boolean) {
      const suffix = randomUUID().slice(0, 8)
      async function createFixture(path: string, data: unknown) {
        const response = await scopedRequest(organizationId, 'POST', path, data)
        await expect(response).toBeOK()
        const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Missing fixture for ${path}`)
        cleanup.unshift(async () => {
          await expect(await scopedRequest(organizationId, 'DELETE', `${path}?id=${id}`)).toBeOK()
        })
        return id
      }
      const productId = await createFixture('/api/catalog/products', {
        title: `Reservation scope ${suffix}`, sku: `TCW19-${suffix}`,
      })
      const catalogVariantId = await createFixture('/api/catalog/variants', {
        productId, name: `Reservation variant ${suffix}`, sku: `TCW19-V-${suffix}`, isDefault: true, isActive: true,
      })
      const scope = { organizationId, tenantId: actor.tenantId }
      const warehouseId = await createFixture('/api/wms/warehouses', {
        ...scope, name: `Reservation warehouse ${suffix}`, code: `TCW19-W-${suffix}`, timezone: 'UTC', isActive: true,
      })
      const locationId = await createFixture('/api/wms/locations', {
        ...scope, warehouseId, code: `BIN-${suffix}`, type: 'bin', isActive: true,
      })
      await createFixture('/api/wms/inventory-profiles', {
        ...scope, catalogProductId: productId, catalogVariantId, defaultUom: 'pcs', defaultStrategy: 'fifo',
      })
      const stock = { ...scope, warehouseId, locationId, catalogVariantId, performedBy: actor.userId }
      const adjust = (delta: number) => scopedRequest(organizationId, 'POST', '/api/wms/inventory/adjust', {
        ...stock, delta, reason: 'TC-WMS-019 scope fixture', referenceType: 'manual', referenceId: randomUUID(),
      })
      await expect(await adjust(1)).toBeOK()
      cleanup.unshift(async () => { await expect(await adjust(-1)).toBeOK() })

      const response = await scopedRequest(organizationId, 'POST', '/api/wms/inventory/reserve', {
        ...scope, warehouseId, catalogVariantId, quantity: 1, sourceType: 'order', sourceId,
      })
      await expect(response).toBeOK()
      const reservationId = expectId((await readJsonSafe<{ reservationId?: string }>(response))?.reservationId, 'Missing reservation')
      const action = { ...scope, reservationId, performedBy: actor.userId }
      cleanup.unshift(async () => {
        await expect(await scopedRequest(organizationId, 'POST', '/api/wms/inventory/release', {
          ...action, reason: 'TC-WMS-019 scope fixture cleanup',
        })).toBeOK()
      })
      if (allocated) {
        await expect(await scopedRequest(organizationId, 'POST', '/api/wms/inventory/allocate', action)).toBeOK()
      }
      return reservationId
    }

    async function expectReservation(response: Awaited<ReturnType<typeof scopedRequest>>, id: string, state: string) {
      await expect(response).toBeOK()
      const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
      expect(body?.items).toMatchObject([{ id, status: 'active', allocation_state: state }])
      expect(body?.items?.[0]).not.toHaveProperty('metadata')
    }

    try {
      const selectedOrgId = expectId(actor.otherOrgId, 'Missing selected organization')
      const homeId = await createReservation(actor.homeOrgId, false)
      const selectedId = await createReservation(selectedOrgId, true)
      await expectReservation(await scopedRequest(actor.homeOrgId, 'GET', listPath), homeId, 'reserved')
      await expectReservation(await scopedRequest(selectedOrgId, 'GET', listPath), selectedId, 'allocated')

      const homeOnly = await createMinimalRoleUser(request, { label: 'wms-reservation-home', features: ['wms.view'] })
      cleanup.unshift(homeOnly.cleanup)
      const wrongScope = await apiRequestWithSelectedOrg(request, 'GET', listPath, {
        token: homeOnly.token, selectedOrgId,
      })
      expect(wrongScope.status()).toBe(422)
      expect(await readJsonSafe(wrongScope)).toMatchObject({ code: 'organization_selection_invalid' })

      const denied = await createMinimalRoleUser(request, { label: 'wms-reservation-denied', features: [] })
      cleanup.unshift(denied.cleanup)
      const forbidden = await apiRequest(request, 'GET', listPath, { token: denied.token })
      expect(forbidden.status()).toBe(403)
    } finally {
      const errors: unknown[] = []
      for (const dispose of cleanup) {
        try {
          await dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Reservation scope fixture cleanup failed')
    }
  })

  test('should reject allocation after a reservation is released without changing balances', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.manage_reservations',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-019 Released ${suffix}`,
        sku: `TCW19-R-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-019 Released Variant ${suffix}`,
        sku: `TCW19-RV-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-019 Released Warehouse ${suffix}`,
        code: `TCW19RW${suffix}`,
        city: 'Wroclaw',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `RELEASE-${suffix}`,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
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

      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: 5,
        reason: 'Seed releasable stock',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })

      const reserveResult = await postAction<{ reservationId?: string | null }>(
        request,
        adminToken,
        '/api/wms/inventory/reserve',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          catalogVariantId: variantId,
          quantity: 3,
          sourceType: 'order',
          sourceId: randomUUID(),
          reason: 'Reserve for released allocation test',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        },
      )

      const reservationId = reserveResult.reservationId ?? null
      expect(reservationId).toBeTruthy()

      await postAction<{ ok?: boolean }>(request, adminToken, '/api/wms/inventory/release', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        reservationId,
        reason: 'Release before allocation rejection test',
        performedBy: scope.userId,
      })

      const balanceBeforeRejectedAllocation = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(balanceBeforeRejectedAllocation).toBeTruthy()

      const rejectedAllocationResponse = await apiRequest(
        request,
        'POST',
        '/api/wms/inventory/allocate',
        {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            reservationId,
            performedBy: scope.userId,
          },
        },
      )
      expect(rejectedAllocationResponse.status()).toBe(409)
      await expect(readJsonSafe<{ error?: string }>(rejectedAllocationResponse)).resolves.toEqual({
        error: 'invalid_reservation_state',
      })

      const balanceAfterRejectedAllocation = await fetchBalance(request, adminToken, warehouseId, variantId)
      expect(toNumber(balanceAfterRejectedAllocation?.quantity_reserved)).toBe(
        toNumber(balanceBeforeRejectedAllocation?.quantity_reserved),
      )
      expect(toNumber(balanceAfterRejectedAllocation?.quantity_allocated)).toBe(
        toNumber(balanceBeforeRejectedAllocation?.quantity_allocated),
      )
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
