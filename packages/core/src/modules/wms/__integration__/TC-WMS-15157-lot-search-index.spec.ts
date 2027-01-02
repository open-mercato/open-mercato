import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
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
import { expectOperation, undoByToken, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import {
  createCrudFixture,
  ensureRoleFeatures,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'
import {
  ensureEnglishLocale,
  expectDialogHasNoFieldErrors,
  fillCombobox,
  inventoryOperationsSection,
  waitForInventoryMutationScope,
  WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'audit_logs'],
}

const LOTS_PATH = '/api/wms/lots'
const WAREHOUSES_PATH = '/api/wms/warehouses'
const LOCATIONS_PATH = '/api/wms/locations'
const PROFILES_PATH = '/api/wms/inventory-profiles'

type LotListItem = {
  id?: string
  lot_number?: string
  sku?: string
  catalog_variant_id?: string
  status?: string
}

type LotListResponse = {
  items?: LotListItem[]
}

type ReserveResponse = {
  allocatedBuckets?: Array<{ locationId: string; lotId: string | null; quantity: string }>
}

async function searchLots(
  request: APIRequestContext,
  token: string,
  params: Record<string, string>,
): Promise<LotListItem[]> {
  const query = new URLSearchParams({ pageSize: '25', ...params })
  const response = await apiRequest(request, 'GET', `${LOTS_PATH}?${query}`, { token })
  expect(response.status(), `GET ${LOTS_PATH}?${query} should return 200`).toBe(200)
  const body = await readJsonSafe<LotListResponse>(response)
  return body?.items ?? []
}

type BalanceCleanupItem = {
  warehouse_id?: string | null
  catalog_variant_id?: string | null
  lot_id?: string | null
  serial_number?: string | null
  quantity_on_hand?: string | number | null
}

async function releaseWarehouseReservationsBestEffort(
  request: APIRequestContext,
  token: string,
  scopeIds: { organizationId: string; tenantId: string },
  warehouseId: string,
): Promise<void> {
  try {
    const query = new URLSearchParams({ warehouseId, status: 'active', page: '1', pageSize: '100' })
    const res = await apiRequest(request, 'GET', `/api/wms/inventory/reservations?${query}`, { token })
    if (!res.ok()) return
    const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(res)
    for (const item of body?.items ?? []) {
      if (!item.id) continue
      try {
        await apiRequest(request, 'POST', '/api/wms/inventory/release', {
          token,
          data: {
            ...scopeIds,
            reservationId: item.id,
            reason: 'TC-WMS-15157 cleanup',
          },
        })
      } catch (cleanupErr) {
        // Best-effort teardown: do not mask test assertions or skip remaining reservations
        void cleanupErr
      }
    }
  } catch (cleanupErr) {
    // Best-effort teardown: do not mask test assertions
    void cleanupErr
  }
}

async function zeroLocationBalancesAndCollectLotIds(
  request: APIRequestContext,
  token: string,
  scopeIds: { organizationId: string; tenantId: string },
  userId: string,
  warehouseId: string,
  locationId: string,
): Promise<string[]> {
  const discoveredLotIds = new Set<string>()
  let balances: BalanceCleanupItem[] = []
  try {
    const params = new URLSearchParams({ locationId, page: '1', pageSize: '100' })
    const response = await apiRequest(request, 'GET', `/api/wms/inventory/balances?${params}`, { token })
    if (!response.ok()) return []
    const body = await readJsonSafe<{ items?: BalanceCleanupItem[] }>(response)
    balances = body?.items ?? []
  } catch (cleanupErr) {
    // Best-effort teardown: return empty list rather than masking test failures
    void cleanupErr
    return []
  }
  for (const balance of balances) {
    if (balance.warehouse_id !== warehouseId) continue
    const balanceLotId = typeof balance.lot_id === 'string' && balance.lot_id.length > 0 ? balance.lot_id : null
    if (balanceLotId) {
      discoveredLotIds.add(balanceLotId)
    }
    const onHand = toNumber(balance.quantity_on_hand)
    if (onHand <= 0 || !balance.catalog_variant_id) continue
    try {
      await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token,
        data: {
          ...scopeIds,
          warehouseId,
          locationId,
          catalogVariantId: balance.catalog_variant_id,
          ...(balanceLotId ? { lotId: balanceLotId } : {}),
          ...(balance.serial_number ? { serialNumber: balance.serial_number } : {}),
          delta: -onHand,
          reason: 'TC-WMS-15157 zero stock for cleanup',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: userId,
        },
      })
    } catch (cleanupErr) {
      // Best-effort teardown: continue zeroing remaining balances and return collected lot ids
      void cleanupErr
    }
  }
  return Array.from(discoveredLotIds)
}

test.describe('TC-WMS-15157: WMS lot query-index sync across receive and lot CRUD (#15157)', () => {
  test('newly received lot is immediately searchable via API, /backend/wms/lots, and Reserve dialog without manual reindex', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8).toUpperCase()
    const warehouseName = `TC-WMS-15157 WH ${suffix}`
    const variantSku = `TCW15157-V-${suffix}`
    const seedLotNumber = `SEED-15157-${suffix}`
    const receivedLotNumber = `BATCH-15157-${suffix}`

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES, 'wms.receive_inventory'],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let seedLotId: string | null = null
    let receivedLotId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-15157 Product ${suffix}`,
        sku: `TCW15157-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-15157 Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, WAREHOUSES_PATH, {
        ...scopeIds,
        name: warehouseName,
        code: `WH15157-${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, LOCATIONS_PATH, {
        ...scopeIds,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, PROFILES_PATH, {
        ...scopeIds,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        trackLot: true,
      })

      // Seed one pre-existing indexed lot so entity_indexes is guaranteed non-empty for wms:inventory_lot
      seedLotId = await createCrudFixture(request, adminToken, LOTS_PATH, {
        ...scopeIds,
        catalogVariantId: variantId,
        sku: variantSku,
        lotNumber: seedLotNumber,
        status: 'available',
      })
      await expect
        .poll(
          async () => (await searchLots(request, adminToken, { search: seedLotNumber })).map((item) => item.id),
          { timeout: 10_000, message: 'Pre-existing lot should be indexed before testing stock receive' },
        )
        .toContain(seedLotId)

      // 1. Receive stock with a brand-new lot number (no manual reindex)
      await postAction(request, adminToken, '/api/wms/inventory/receive', {
        ...scopeIds,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        lotNumber: receivedLotNumber,
        quantity: 2,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
        reason: 'TC-WMS-15157 receive',
      })

      // 2. Verify GET /api/wms/lots?search=<lotNumber> and variant-scoped lookup immediately find the received lot
      await expect
        .poll(
          async () => {
            const items = await searchLots(request, adminToken, {
              catalogVariantId: variantId!,
              search: receivedLotNumber,
            })
            return items.find((item) => item.lot_number === receivedLotNumber)?.id ?? null
          },
          { timeout: 10_000, message: 'GET /api/wms/lots?search=<lotNumber> should return the newly received lot' },
        )
        .toBeTruthy()

      const matchedLots = await searchLots(request, adminToken, { search: receivedLotNumber })
      receivedLotId = expectId(
        matchedLots.find((item) => item.lot_number === receivedLotNumber)?.id,
        'Global /api/wms/lots?search=<lotNumber> should return the newly received lot',
      )

      // 3. Verify /backend/wms/lots search finds the newly received lot in the UI
      await ensureEnglishLocale(page)
      await login(page, 'admin')
      await page.goto('/backend/wms/lots')
      const searchInput = page.getByPlaceholder(/search lots/i)
      await expect(searchInput).toBeVisible()
      await searchInput.fill(receivedLotNumber)
      await expect(page.getByRole('link', { name: receivedLotNumber })).toBeVisible({ timeout: 15_000 })

      // 4. Verify the Reserve dialog on /backend/wms/inventory finds and reserves from the newly received lot
      await page.goto('/backend/wms/inventory')
      await waitForInventoryMutationScope(page)
      await inventoryOperationsSection(page)
        .getByRole('button', { name: 'Reserve', exact: true })
        .click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'Reserve inventory' })
      await expect(dialog).toBeVisible()

      await fillCombobox(page, 'Select warehouse…', warehouseName, {
        scope: dialog,
        suggestionsApiPath: '/api/wms/warehouses',
      })
      await fillCombobox(page, 'Search SKU or name…', variantSku, {
        scope: dialog,
        suggestionsApiPath: '/api/catalog/variants',
      })

      const lotInput = dialog.getByPlaceholder('Any lot (system selects)…', { exact: true })
      await lotInput.click()
      await lotInput.fill(receivedLotNumber)
      await expect(
        page.getByRole('option', { name: new RegExp(`^${receivedLotNumber}`) }),
      ).toBeVisible({ timeout: 15_000 })
      await lotInput.press('Tab')
      await expect(lotInput).toHaveValue(receivedLotNumber)
      await expectDialogHasNoFieldErrors(dialog)

      const reserveResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes('/api/wms/inventory/reserve'),
      )
      await dialog.getByRole('button', { name: /^Reserve/ }).click()
      const reserveResponse = await reserveResponsePromise
      expect(reserveResponse.request().postDataJSON()).toMatchObject({ lotId: receivedLotId })
      expect(reserveResponse.status()).toBe(200)

      const reserveBody = (await reserveResponse.json()) as ReserveResponse
      expect(reserveBody.allocatedBuckets).toEqual([
        expect.objectContaining({ locationId, lotId: receivedLotId }),
      ])
      await expect(page.getByText('Reservation created successfully.').first()).toBeVisible()
      await expect(dialog).toHaveCount(0)
    } finally {
      const cleanupLotIds = new Set<string>()
      if (receivedLotId) cleanupLotIds.add(receivedLotId)
      if (seedLotId) cleanupLotIds.add(seedLotId)
      if (warehouseId) {
        await releaseWarehouseReservationsBestEffort(request, adminToken, scopeIds, warehouseId)
      }
      if (warehouseId && locationId) {
        for (const discoveredId of await zeroLocationBalancesAndCollectLotIds(
          request,
          adminToken,
          scopeIds,
          scope.userId,
          warehouseId,
          locationId,
        )) {
          cleanupLotIds.add(discoveredId)
        }
      }
      for (const id of cleanupLotIds) {
        await deleteGeneralEntityIfExists(request, adminToken, LOTS_PATH, id)
      }
      await deleteGeneralEntityIfExists(request, adminToken, PROFILES_PATH, profileId)
      await deleteGeneralEntityIfExists(request, adminToken, LOCATIONS_PATH, locationId)
      await deleteGeneralEntityIfExists(request, adminToken, WAREHOUSES_PATH, warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })

  test('lot CRUD (create, update, delete, undo) and ASN receive keep lots immediately searchable', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8).toUpperCase()
    const variantSku = `TCW15157C-V-${suffix}`
    const initialLotNumber = `CRUD-A-${suffix}`
    const updatedLotNumber = `CRUD-B-${suffix}`
    const createUndoLotNumber = `UNDO-C-${suffix}`
    const asnLotNumber = `ASN-LOT-${suffix}`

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
        'wms.manage_asn',
        'wms.receive_inventory',
        'wms.manage_putaway',
      ],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let stagingLocationId: string | null = null
    let lotId: string | null = null
    let createUndoLotId: string | null = null
    let asnId: string | null = null
    let asnLotId: string | null = null
    let putawayTaskIds: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-15157 CRUD Product ${suffix}`,
        sku: `TCW15157C-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-15157 CRUD Variant ${suffix}`,
        sku: variantSku,
      })
      warehouseId = await createCrudFixture(request, adminToken, WAREHOUSES_PATH, {
        ...scopeIds,
        name: `TC-WMS-15157 CRUD WH ${suffix}`,
        code: `WH15157C-${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      stagingLocationId = await createCrudFixture(request, adminToken, LOCATIONS_PATH, {
        ...scopeIds,
        warehouseId,
        code: `STG-${suffix}`,
        type: 'staging',
        isActive: true,
      })

      // 1. Create a lot via POST /api/wms/lots and verify it is searchable immediately
      const createRes = await apiRequest(request, 'POST', LOTS_PATH, {
        token: adminToken,
        data: {
          ...scopeIds,
          catalogVariantId: variantId,
          sku: variantSku,
          lotNumber: initialLotNumber,
          status: 'available',
        },
      })
      expect(createRes.status(), 'POST /api/wms/lots should create the lot').toBe(201)
      lotId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'Lot creation should return an id')

      await expect
        .poll(
          async () => (await searchLots(request, adminToken, { search: initialLotNumber })).map((item) => item.id),
          { timeout: 10_000, message: 'Newly created lot should be immediately searchable' },
        )
        .toContain(lotId)

      // 2. Update the lot number and verify search matches the new number and drops the old number
      const updateRes = await apiRequest(request, 'PUT', LOTS_PATH, {
        token: adminToken,
        data: {
          id: lotId,
          ...scopeIds,
          lotNumber: updatedLotNumber,
        },
      })
      expect(updateRes.status(), 'PUT /api/wms/lots should update the lot number').toBe(200)

      await expect
        .poll(
          async () => (await searchLots(request, adminToken, { search: updatedLotNumber })).map((item) => item.id),
          { timeout: 10_000, message: 'Updated lot should be searchable by its new lot number' },
        )
        .toContain(lotId)

      await expect
        .poll(
          async () => (await searchLots(request, adminToken, { search: initialLotNumber })).map((item) => item.id),
          { timeout: 10_000, message: 'Old lot number should no longer match after update' },
        )
        .not.toContain(lotId)

      // 3. Undo the update (when undo tests are enabled) and verify search reverts
      if (!undoTestsDisabled()) {
        const updateOp = expectOperation(updateRes, 'wms.lots.update')
        const undoUpdateRes = await undoByToken(request, adminToken, updateOp.undoToken)
        expect(undoUpdateRes.status(), 'Undo of wms.lots.update should restore original lot number').toBe(200)

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: initialLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Original lot number should match again after update undo' },
          )
          .toContain(lotId)

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: updatedLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Reverted lot number should no longer match after update undo' },
          )
          .not.toContain(lotId)

        const reUpdateRes = await apiRequest(request, 'PUT', LOTS_PATH, {
          token: adminToken,
          data: {
            id: lotId,
            ...scopeIds,
            lotNumber: updatedLotNumber,
          },
        })
        expect(reUpdateRes.status(), 'Re-applying updated lot number should succeed').toBe(200)

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: updatedLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Re-updated lot number should be searchable before delete' },
          )
          .toContain(lotId)
      }

      // 4. Delete the lot and verify search removes it
      const deleteRes = await apiRequest(request, 'DELETE', `${LOTS_PATH}?id=${encodeURIComponent(lotId)}`, {
        token: adminToken,
      })
      expect(deleteRes.status(), 'DELETE /api/wms/lots should soft-delete the lot').toBe(200)

      await expect
        .poll(
          async () => (await searchLots(request, adminToken, { search: updatedLotNumber })).map((item) => item.id),
          { timeout: 10_000, message: 'Deleted lot should be removed from search results' },
        )
        .not.toContain(lotId)

      // 5. Undo the delete and test create-undo (when undo tests are enabled)
      if (!undoTestsDisabled()) {
        const deleteOp = expectOperation(deleteRes, 'wms.lots.delete')
        const undoDeleteRes = await undoByToken(request, adminToken, deleteOp.undoToken)
        expect(undoDeleteRes.status(), 'Undo of wms.lots.delete should restore the lot').toBe(200)

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: updatedLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Restored lot should be searchable again after delete undo' },
          )
          .toContain(lotId)

        const create2Res = await apiRequest(request, 'POST', LOTS_PATH, {
          token: adminToken,
          data: {
            ...scopeIds,
            catalogVariantId: variantId,
            sku: variantSku,
            lotNumber: createUndoLotNumber,
            status: 'available',
          },
        })
        expect(create2Res.status(), 'Second lot creation should return 201').toBe(201)
        createUndoLotId = expectId(
          (await readJsonSafe<{ id?: string }>(create2Res))?.id,
          'Second lot creation should return an id',
        )

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: createUndoLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Second lot should be searchable immediately after creation' },
          )
          .toContain(createUndoLotId)

        const create2Op = expectOperation(create2Res, 'wms.lots.create')
        const undoCreateRes = await undoByToken(request, adminToken, create2Op.undoToken)
        expect(undoCreateRes.status(), 'Undo of wms.lots.create should archive the lot').toBe(200)

        await expect
          .poll(
            async () => (await searchLots(request, adminToken, { search: createUndoLotNumber })).map((item) => item.id),
            { timeout: 10_000, message: 'Undone created lot should disappear from search results' },
          )
          .not.toContain(createUndoLotId)
      }

      // 6. ASN receiving with a brand-new lotNumber also indexes the lot immediately
      const asnCreateRes = await apiRequest(request, 'POST', '/api/wms/asns', {
        token: adminToken,
        data: {
          ...scopeIds,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN15157-${suffix}`,
          lines: [{ catalogVariantId: variantId, expectedQty: 2, lotNumber: asnLotNumber }],
        },
      })
      expect(asnCreateRes.status(), 'POST /api/wms/asns should create the ASN').toBe(201)
      const asnCreated = await readJsonSafe<{ id?: string; lineIds?: string[] }>(asnCreateRes)
      asnId = expectId(asnCreated?.id, 'ASN creation should return an id')
      const asnLineId = expectId(asnCreated?.lineIds?.[0], 'ASN creation should return a line id')

      const asnReceiveResult = await postAction<{ putawayTaskIds?: string[] }>(
        request,
        adminToken,
        `/api/wms/asns/${asnId}/receive`,
        {
          ...scopeIds,
          lineId: asnLineId,
          receivedQty: 2,
          targetReceivedQty: 2,
          targetStagingLocationId: stagingLocationId,
          qcStatus: 'passed',
          lotNumber: asnLotNumber,
          performedBy: scope.userId,
          idempotencyKey: randomUUID(),
        },
      )
      putawayTaskIds = asnReceiveResult?.putawayTaskIds ?? []

      await expect
        .poll(
          async () => {
            const items = await searchLots(request, adminToken, {
              catalogVariantId: variantId!,
              search: asnLotNumber,
            })
            return items.find((item) => item.lot_number === asnLotNumber)?.id ?? null
          },
          { timeout: 10_000, message: 'ASN-received lot should be immediately searchable without manual reindex' },
        )
        .toBeTruthy()

      const asnLots = await searchLots(request, adminToken, { search: asnLotNumber })
      asnLotId = asnLots.find((item) => item.lot_number === asnLotNumber)?.id ?? null
    } finally {
      const cleanupLotIds = new Set<string>()
      if (asnLotId) cleanupLotIds.add(asnLotId)
      if (createUndoLotId) cleanupLotIds.add(createUndoLotId)
      if (lotId) cleanupLotIds.add(lotId)
      for (const taskId of putawayTaskIds) {
        try {
          await apiRequest(request, 'POST', `/api/wms/putaway-tasks/${encodeURIComponent(taskId)}/cancel`, {
            token: adminToken,
            data: { ...scopeIds },
          })
        } catch (cleanupErr) {
          // Best-effort teardown: continue to task delete and remaining cleanup
          void cleanupErr
        }
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/putaway-tasks', taskId)
      }
      if (warehouseId && stagingLocationId) {
        for (const discoveredId of await zeroLocationBalancesAndCollectLotIds(
          request,
          adminToken,
          scopeIds,
          scope.userId,
          warehouseId,
          stagingLocationId,
        )) {
          cleanupLotIds.add(discoveredId)
        }
      }
      for (const id of cleanupLotIds) {
        await deleteGeneralEntityIfExists(request, adminToken, LOTS_PATH, id)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      await deleteGeneralEntityIfExists(request, adminToken, LOCATIONS_PATH, stagingLocationId)
      await deleteGeneralEntityIfExists(request, adminToken, WAREHOUSES_PATH, warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
