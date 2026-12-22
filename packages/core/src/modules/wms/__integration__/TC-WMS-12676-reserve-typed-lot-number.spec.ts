import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  fetchReservations,
  postAction,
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
  dependsOnModules: ['wms', 'catalog'],
}

type ReserveResponse = {
  allocatedBuckets?: Array<{ locationId: string; lotId: string | null; quantity: string }>
}

type ReserveFixture = {
  scopeIds: { organizationId: string; tenantId: string }
  warehouseName: string
  variantSku: string
  locationId: string
  laterLotNumber: string
  laterLotId: string
  cleanup: () => Promise<void>
}

async function seedTwoLotStock(
  request: APIRequestContext,
  adminToken: string,
  userId: string,
  scopeIds: { organizationId: string; tenantId: string },
): Promise<ReserveFixture> {
  const suffix = randomUUID().slice(0, 8)
  const warehouseName = `TC-WMS-12676 Warehouse ${suffix}`
  const variantSku = `TCW12676-V-${suffix}`
  const laterLotNumber = `LOT-B-${suffix}`
  let productId: string | null = null
  let warehouseId: string | null = null
  let locationId: string | null = null
  let profileId: string | null = null
  const lotIds: string[] = []

  const cleanup = async () => {
    try {
      if (warehouseId) {
        const reservations = await fetchReservations(request, adminToken, {
          warehouseId,
          status: 'active',
        })
        for (const reservation of reservations) {
          await postAction(request, adminToken, '/api/wms/inventory/release', {
            ...scopeIds,
            reservationId: reservation.id,
            reason: 'TC-WMS-12676 cleanup',
          })
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      for (const lotId of lotIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
    }
  }

  try {
    productId = await createProductFixture(request, adminToken, {
      title: `TC-WMS-12676 Product ${suffix}`,
      sku: `TCW12676-P-${suffix}`,
    })
    const variantId = await createVariantFixture(request, adminToken, {
      productId,
      name: `TC-WMS-12676 Variant ${suffix}`,
      sku: variantSku,
    })
    warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
      ...scopeIds,
      name: warehouseName,
      code: `TCW76${suffix}`,
      city: 'Lodz',
      country: 'PL',
      timezone: 'Europe/Warsaw',
      isActive: true,
    })
    locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
      ...scopeIds,
      warehouseId,
      code: `BIN-${suffix}`,
      type: 'bin',
      isActive: true,
    })
    profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
      ...scopeIds,
      catalogProductId: productId,
      catalogVariantId: variantId,
      defaultUom: 'pcs',
      defaultStrategy: 'fefo',
      trackLot: true,
      trackExpiration: true,
    })
    const lotFixtures = [
      { number: `LOT-A-${suffix}`, expiresAt: '2099-06-30T12:00:00.000Z' },
      { number: laterLotNumber, expiresAt: '2099-12-31T12:00:00.000Z' },
    ]
    for (const lot of lotFixtures) {
      const lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        ...scopeIds,
        catalogVariantId: variantId,
        sku: variantSku,
        lotNumber: lot.number,
        expiresAt: lot.expiresAt,
      })
      lotIds.push(lotId)
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        ...scopeIds,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        lotId,
        delta: 6,
        reason: 'TC-WMS-12676 seed',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: userId,
      })
    }
  } catch (error) {
    await cleanup()
    throw error
  }

  return {
    scopeIds,
    warehouseName,
    variantSku,
    locationId,
    laterLotNumber,
    laterLotId: lotIds[1],
    cleanup,
  }
}

async function openReserveDialog(page: Page, fixture: ReserveFixture): Promise<Locator> {
  await ensureEnglishLocale(page)
  await login(page, 'admin')
  await page.goto('/backend/wms/inventory')
  await waitForInventoryMutationScope(page)

  await inventoryOperationsSection(page)
    .getByRole('button', { name: 'Reserve', exact: true })
    .click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Reserve inventory' })
  await expect(dialog).toBeVisible()

  await fillCombobox(page, 'Select warehouse…', fixture.warehouseName, {
    scope: dialog,
    suggestionsApiPath: '/api/wms/warehouses',
  })
  await fillCombobox(page, 'Search SKU or name…', fixture.variantSku, {
    scope: dialog,
    suggestionsApiPath: '/api/catalog/variants',
  })
  return dialog
}

test.describe('TC-WMS-12676: Reserve dialog typed lot number', () => {
  test('reserves the lot whose number is typed without picking the suggestion', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES],
    )

    try {
      const fixture = await seedTwoLotStock(request, adminToken, scope.userId, scopeIds)
      try {
        const dialog = await openReserveDialog(page, fixture)

        const lotInput = dialog.getByPlaceholder('Any lot (system selects)…', { exact: true })
        await lotInput.click()
        await lotInput.fill(fixture.laterLotNumber)
        await expect(
          page.getByRole('option', { name: new RegExp(`^${fixture.laterLotNumber}`) }),
        ).toBeVisible({ timeout: 15_000 })
        await lotInput.press('Tab')
        await expect(lotInput).toHaveValue(fixture.laterLotNumber)
        await expectDialogHasNoFieldErrors(dialog)

        const responsePromise = page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            response.url().includes('/api/wms/inventory/reserve'),
        )
        await dialog.getByRole('button', { name: /^Reserve/ }).click()
        const response = await responsePromise
        expect(response.request().postDataJSON()).toMatchObject({ lotId: fixture.laterLotId })
        expect(response.status()).toBe(200)

        const body = (await response.json()) as ReserveResponse
        expect(body.allocatedBuckets).toEqual([
          expect.objectContaining({ locationId: fixture.locationId, lotId: fixture.laterLotId }),
        ])
        await expect(page.getByText('Reservation created successfully.').first()).toBeVisible()
        await expect(dialog).toHaveCount(0)
      } finally {
        await fixture.cleanup()
      }
    } finally {
      await restoreAdminAcl()
    }
  })

  test('shows a field error instead of reserving another lot when the typed number is unknown', async ({
    page,
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeIds = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [...WMS_INVENTORY_CONSOLE_ROW_ACTION_FEATURES],
    )

    try {
      const fixture = await seedTwoLotStock(request, adminToken, scope.userId, scopeIds)
      try {
        const dialog = await openReserveDialog(page, fixture)
        const reserveRequests: string[] = []
        page.on('request', (outgoing) => {
          if (outgoing.method() === 'POST' && outgoing.url().includes('/api/wms/inventory/reserve')) {
            reserveRequests.push(outgoing.url())
          }
        })

        const lotInput = dialog.getByPlaceholder('Any lot (system selects)…', { exact: true })
        await lotInput.click()
        await lotInput.fill(`${fixture.laterLotNumber}-MISSING`)
        await lotInput.press('Tab')

        await dialog.getByRole('button', { name: /^Reserve/ }).click()
        const notFoundError = dialog.getByText(
          'No lot with this number exists for the selected variant.',
        )
        await expect(notFoundError).toBeVisible()
        // Wait past ComboboxInput's blur-close commit timer (250–1000ms) so a delayed
        // commit of the same rejected text cannot erase the inline validation error.
        await page.waitForTimeout(1200)
        await expect(notFoundError).toBeVisible()
        await expect(dialog).toBeVisible()
        expect(reserveRequests).toEqual([])
      } finally {
        await fixture.cleanup()
      }
    } finally {
      await restoreAdminAcl()
    }
  })
})
