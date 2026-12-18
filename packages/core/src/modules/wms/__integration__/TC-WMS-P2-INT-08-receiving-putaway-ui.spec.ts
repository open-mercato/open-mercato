import { randomUUID } from 'node:crypto'
import { expect, test as base, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  postAction,
} from './helpers/wmsFixtures'
import {
  fillCombobox,
  selectLocationComboboxOption,
  setWmsLocale,
  submitInventoryDialog,
  waitForDialogSubmitReady,
  waitForWmsMutationAccess,
} from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type FixtureLifecycle = {
  request: APIRequestContext
  registerCleanup: (cleanup: () => Promise<void>) => () => Promise<void>
}

const test = base.extend<{ fixtureLifecycle: FixtureLifecycle }>({
  fixtureLifecycle: async ({ baseURL }, provideFixture) => {
    const request = await playwrightRequest.newContext({ baseURL })
    let cleanup: (() => Promise<void>) | null = null
    let cleanupPromise: Promise<void> | null = null
    const runCleanup = () => {
      if (!cleanup) return Promise.resolve()
      cleanupPromise ??= cleanup()
      return cleanupPromise
    }
    try {
      await provideFixture({
        request,
        registerCleanup: (callback) => {
          cleanup = callback
          return runCleanup
        },
      })
    } finally {
      try {
        await runCleanup()
      } finally {
        await request.dispose()
      }
    }
  },
})

/**
 * Receiving a line and completing its putaway task makes the ASN permanently
 * undeletable through `DELETE /api/wms/asns` — `hasAsnDeleteBlockingLineActivity`
 * refuses once any line has `receivedQty > 0` or `qcStatus !== 'pending'`, and that
 * guard is intentional (receipt activity must stay auditable in production). This
 * test-scoped teardown hard-deletes the fixture's receipt trail directly instead of
 * trying to work around the guard, then verifies the ASN and its putaway tasks are
 * actually gone so a future regression here fails loudly instead of leaking fixtures
 * silently.
 *
 * Putaway tasks are discovered by `metadata->>'asnId'` (set by `findOrCreatePutawayForReceipt`
 * in `commands/asn.ts`) rather than by the id a completion response returns — receiving a
 * line always opens a task, but that id is only known once completion succeeds, so a test
 * that fails between receiving and completion would otherwise leak an open task.
 *
 * The initial `DELETE` is wrapped in its own try/catch: when the shared test budget
 * closes this test's request context mid-await, Playwright throws
 * (`Target page, context or browser has been closed`) instead of returning a response.
 * An uncaught throw here would abort the caller's `finally` block before it reaches the
 * other fixture deletions and `restoreAdminAcl()`, so a timed-out test would both leak
 * the ASN/putaway rows and leave the role ACL mutated. Treating that throw the same as
 * a blocked 409 — and verifying cleanup through direct DB queries rather than another
 * `apiRequest` call that could fail the same way — keeps this helper callable (and its
 * caller's teardown chain intact) even against an already-closed context.
 */
async function purgeReceivedAsnFixture(
  request: APIRequestContext,
  token: string,
  params: { asnId: string },
): Promise<void> {
  const { asnId } = params
  let deletedViaApi = false
  let deleteStatus: number | null = null
  try {
    const deleteResponse = await apiRequest(request, 'DELETE', `/api/wms/asns?id=${encodeURIComponent(asnId)}`, {
      token,
    })
    deleteStatus = deleteResponse.status()
    deletedViaApi = deleteResponse.ok()
  } catch {
    deletedViaApi = false
  }
  if (deleteStatus !== null && !deletedViaApi) {
    expect(deleteStatus, `Unexpected DELETE /api/wms/asns status for ${asnId}`).toBe(409)
  }

  await withClient(async (client) => {
    await client.query(`delete from wms_putaway_tasks where metadata ->> 'asnId' = $1`, [asnId])
    await client.query('delete from wms_receiving_lines where asn_id = $1', [asnId])
    await client.query('delete from wms_asns where id = $1', [asnId])
  })

  const remainingAsns = await withClient((client) =>
    client.query<{ id: string }>('select id from wms_asns where id = $1', [asnId]),
  )
  expect(remainingAsns.rows.length, `ASN ${asnId} still present after cleanup`).toBe(0)

  const remainingTasks = await withClient((client) =>
    client.query<{ id: string }>(`select id from wms_putaway_tasks where metadata ->> 'asnId' = $1`, [asnId]),
  )
  expect(
    remainingTasks.rows.length,
    `Putaway tasks for ASN ${asnId} still present after cleanup`,
  ).toBe(0)
}

/**
 * WMS-P2-INT-08 / Source: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
 * Receive ASN line and complete putaway from backend queues.
 */
test.describe('TC-WMS-P2-INT-08: ASN receive + putaway UI', () => {
  test('receives an ASN line and completes putaway from backend pages', async ({ page, fixtureLifecycle }, testInfo) => {
    const request = fixtureLifecycle.request
    test.slow()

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
        'wms.manage_asn',
        'wms.manage_putaway',
        'wms.receive_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binId: string | null = null
    let profileId: string | null = null
    let asnId: string | null = null
    let lineId: string | null = null
    const warehouseName = `P2-UI WH ${suffix}`
    const stagingCode = `STG-${suffix}`
    const binCode = `BIN-${suffix}`
    const variantSku = `P2UI-V-${suffix}`
    const asnRef = `ASN-UI-${suffix}`

    const cleanup = fixtureLifecycle.registerCleanup(async () => {
      try {
        if (asnId) {
          await purgeReceivedAsnFixture(request, adminToken, { asnId })
        }
        if (profileId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        }
        if (binId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
        }
        if (stagingId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
        }
        if (warehouseId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        }
        if (productId) {
          await deleteCatalogProductIfExists(request, adminToken, productId)
        }
      } finally {
        await restoreAdminAcl()
      }
    })

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `P2 UI ASN ${suffix}`,
        sku: `P2UI-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `P2 UI Variant ${suffix}`,
        sku: variantSku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `P2U${suffix}`,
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
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: binCode,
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

      const asnCreate = await postAction<{ id?: string; lineIds?: string[] }>(
        request,
        adminToken,
        '/api/wms/asns',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: asnRef,
          status: 'in_transit',
          lines: [
            {
              catalogVariantId: variantId,
              expectedQty: 5,
              targetStagingLocationId: stagingId,
            },
          ],
        },
      )
      asnId = asnCreate.id ?? null
      lineId = asnCreate.lineIds?.[0] ?? null
      expect(asnId).toBeTruthy()
      expect(lineId).toBeTruthy()

      await login(page, 'admin')
      await Promise.all([waitForWmsMutationAccess(page), page.goto(`/backend/wms/asns/${asnId}`)])

      await expect(page.getByRole('heading', { name: asnRef })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole('heading', { name: /Receiving lines/i })).toBeVisible()

      await page.getByRole('button', { name: /Open actions|Otwórz akcje/i }).first().click()
      await page.getByRole('menuitem', { name: /Receive line/i }).click()

      const receiveDialog = page.getByRole('dialog').filter({ hasText: /Receive ASN line/i }).first()
      await expect(receiveDialog).toBeVisible()

      // ASN create already seeds targetStagingLocationId; assert the resolved label
      // rather than re-typing into ComboboxInput (allowCustomValues=false).
      await expect(receiveDialog.getByPlaceholder('Select staging or dock')).toHaveValue(
        stagingCode,
        { timeout: 10_000 },
      )

      const receiveResponse = await submitInventoryDialog(page, receiveDialog, {
        submitTestId: 'receive-asn-submit',
        apiPath: `/api/wms/asns/${asnId}/receive`,
      })
      expect(receiveResponse.ok()).toBeTruthy()

      await expect(receiveDialog).toBeHidden({ timeout: 10_000 })
      await expect(page.getByText(/Passed|QC/i).first()).toBeVisible()

      await Promise.all([waitForWmsMutationAccess(page), page.goto('/backend/wms/putaway')])
      await expect(page.getByRole('heading', { level: 1, name: /Putaway queue/i })).toBeVisible({
        timeout: 15_000,
      })

      const putawayRow = page.getByRole('row').filter({ hasText: stagingCode }).first()
      await expect(putawayRow).toBeVisible({ timeout: 15_000 })
      await putawayRow.getByRole('button', { name: /Open actions|Otwórz akcje/i }).click()
      await page.getByRole('menuitem', { name: /Complete/i }).click()

      const putawayDialog = page.getByRole('dialog').filter({ hasText: /Complete putaway/i }).first()
      await expect(putawayDialog).toBeVisible()
      await expect(putawayDialog.getByTestId('complete-putaway-qty')).toHaveValue('5')

      const targetInput = putawayDialog.getByPlaceholder('Select destination location')
      await putawayDialog.getByTestId('complete-putaway-qty').fill('3')
      await targetInput.click()
      await expect(page.getByRole('option', { name: binCode, exact: true })).toBeVisible()
      const isDestinationSearch = (url: URL) =>
        url.pathname === '/api/wms/locations'
        && url.searchParams.get('warehouseId') === warehouseId
        && url.searchParams.get('search') === binCode
      await page.route(isDestinationSearch, (route) => route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Lookup unavailable' }),
      }))
      await Promise.all([
        page.waitForResponse((response) => isDestinationSearch(new URL(response.url())) && response.status() === 500),
        targetInput.fill(binCode),
      ])
      await expect(targetInput).toBeDisabled()
      await expect(putawayDialog.getByRole('alert')).toContainText('Could not load destination locations')
      await expect(page.getByRole('status').filter({ hasText: 'No matches found' })).toHaveCount(0)
      const errorScreenshot = testInfo.outputPath('destination-lookup-error.png')
      await page.screenshot({ path: errorScreenshot, fullPage: true })
      await testInfo.attach('Destination lookup error', { path: errorScreenshot, contentType: 'image/png' })
      await page.unroute(isDestinationSearch)
      await putawayDialog.getByRole('button', { name: 'Retry locations', exact: true }).click()
      await expect(targetInput).toBeEnabled()
      await expect(putawayDialog.getByRole('alert')).toBeHidden()
      await expect(targetInput).toHaveValue(binCode)
      await expect(putawayDialog.getByTestId('complete-putaway-qty')).toHaveValue('3')
      const recoveredScreenshot = testInfo.outputPath('destination-lookup-recovered.png')
      await page.screenshot({ path: recoveredScreenshot, fullPage: true })
      await testInfo.attach('Destination lookup recovered', { path: recoveredScreenshot, contentType: 'image/png' })
      await putawayDialog.getByTestId('complete-putaway-qty').fill('5')

      await selectLocationComboboxOption(
        page,
        putawayDialog,
        'Select destination location',
        binCode,
      )

      const completeResponse = await submitInventoryDialog(page, putawayDialog, {
        submitTestId: 'complete-putaway-submit',
        apiPath: '/api/wms/putaway-tasks/',
      })
      expect(completeResponse.url()).toContain('/complete')
      expect(completeResponse.ok()).toBeTruthy()
      await expect(putawayDialog).toBeHidden({ timeout: 10_000 })
    } finally {
      await cleanup()
    }
  })

  test('blocks invalid submits with translated messages in Create ASN, Receive line, and Complete putaway (Polish)', async ({
    page,
    fixtureLifecycle,
  }) => {
    test.slow()
    const request = fixtureLifecycle.request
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
        'wms.manage_asn',
        'wms.manage_putaway',
        'wms.receive_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binId: string | null = null
    let profileId: string | null = null
    let asnId: string | null = null
    const warehouseName = `P2-I18N WH ${suffix}`
    const stagingCode = `I18N-STG-${suffix}`
    const binCode = `I18N-BIN-${suffix}`
    const variantSku = `P2I18N-V-${suffix}`
    const asnRef = `ASN-I18N-${suffix}`
    const postRequests: string[] = []

    const cleanup = fixtureLifecycle.registerCleanup(async () => {
      try {
        if (asnId) {
          await purgeReceivedAsnFixture(request, adminToken, { asnId })
        }
        if (profileId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        }
        if (binId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
        }
        if (stagingId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
        }
        if (warehouseId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        }
        if (productId) {
          await deleteCatalogProductIfExists(request, adminToken, productId)
        }
      } finally {
        await restoreAdminAcl()
      }
    })

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `P2 I18N ASN ${suffix}`,
        sku: `P2I18N-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `P2 I18N Variant ${suffix}`,
        sku: variantSku,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: warehouseName,
        code: `P2I${suffix}`,
        city: 'Wroclaw',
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
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: binCode,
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

      const asnCreate = await postAction<{ id?: string; lineIds?: string[] }>(
        request,
        adminToken,
        '/api/wms/asns',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: asnRef,
          status: 'in_transit',
          lines: [
            {
              catalogVariantId: variantId,
              expectedQty: 5,
              targetStagingLocationId: stagingId,
            },
          ],
        },
      )
      asnId = asnCreate.id ?? null
      expect(asnId).toBeTruthy()

      await login(page, 'admin')
      await setWmsLocale(page, 'pl')
      page.on('request', (req) => {
        if (req.method() === 'POST') postRequests.push(req.url())
      })

      // Create ASN: an empty submit surfaces translated warehouse/variant errors and writes nothing.
      // The very first submit on a freshly opened dialog races the ASN mutation-access resolution
      // (useWmsInventoryMutationAccess's scopeReady only flips true once the feature-check round
      // trip commits); `toPass` re-clicks submit — a harmless, idempotent action — until either the
      // error renders or the timeout elapses, instead of asserting against a single racy attempt.
      await Promise.all([waitForWmsMutationAccess(page), page.goto('/backend/wms/asns')])
      await page.getByRole('button', { name: 'Utwórz ASN' }).first().click()
      let createDialog = page.getByRole('dialog').filter({ hasText: 'Utwórz ASN' }).first()
      await expect(createDialog).toBeVisible()

      await expect(async () => {
        await createDialog.getByTestId('create-asn-submit').click()
        await expect(createDialog.getByText('Wybierz magazyn.')).toBeVisible({ timeout: 3_000 })
      }).toPass({ timeout: 20_000 })
      await expect(createDialog.getByText('Wybierz wariant.')).toBeVisible()
      await expect(createDialog.getByText('Invalid UUID')).toHaveCount(0)
      await expect(createDialog.getByText(/Too small/)).toHaveCount(0)
      expect(postRequests.some((url) => url.includes('/api/wms/asns'))).toBe(false)

      // Close and reopen: `fieldErrors` only resets when the dialog's `open` prop flips, not by
      // editing a field, so reusing this instance for the next check would see the warehouse/variant
      // errors above as still-present "stale" alerts instead of a clean slate.
      await createDialog.getByRole('button', { name: 'Anuluj' }).click()
      await expect(createDialog).toBeHidden({ timeout: 10_000 })

      // A nonpositive expected quantity, submitted with Ctrl+Enter, surfaces a translated error too.
      await page.getByRole('button', { name: 'Utwórz ASN' }).first().click()
      createDialog = page.getByRole('dialog').filter({ hasText: 'Utwórz ASN' }).first()
      await expect(createDialog).toBeVisible()

      await fillCombobox(page, 'Wybierz magazyn', warehouseName, {
        scope: createDialog,
        suggestionsApiPath: '/api/wms/warehouses',
      })
      await fillCombobox(page, 'Szukaj wariantu lub SKU', variantSku, {
        scope: createDialog,
        suggestionsApiPath: '/api/wms/catalog-variant-labels',
      })
      const expectedQtyInput = createDialog.locator('input[type="number"]').first()
      await expectedQtyInput.fill('0')
      await expectedQtyInput.press('Control+Enter')
      await expect(createDialog.getByText('Oczekiwana ilość musi być większa od 0.')).toBeVisible()
      await expect(createDialog.getByText(/Too small/)).toHaveCount(0)
      expect(postRequests.some((url) => url.includes('/api/wms/asns'))).toBe(false)

      await createDialog.getByRole('button', { name: 'Anuluj' }).click()
      await expect(createDialog).toBeHidden({ timeout: 10_000 })

      // Receive line: a nonpositive received quantity, submitted with Ctrl+Enter, surfaces a translated error.
      await Promise.all([waitForWmsMutationAccess(page), page.goto(`/backend/wms/asns/${asnId}`)])
      await page.getByRole('button', { name: /Open actions|Otwórz akcje/i }).first().click()
      await page.getByRole('menuitem', { name: 'Przyjmij pozycję' }).click()

      let receiveDialog = page.getByRole('dialog').filter({ hasText: 'Przyjmij pozycję ASN' }).first()
      await expect(receiveDialog).toBeVisible()
      await waitForDialogSubmitReady(page, receiveDialog, 'receive-asn-submit')
      const invalidReceivedQtyInput = receiveDialog.getByTestId('receive-asn-qty')
      await invalidReceivedQtyInput.fill('0')
      await invalidReceivedQtyInput.press('Control+Enter')
      await expect(receiveDialog.getByText('Przyjęta ilość musi być większa od 0.')).toBeVisible()
      await expect(receiveDialog.getByText(/Too small/)).toHaveCount(0)
      expect(
        postRequests.some((url) => url.includes(`/api/wms/asns/${asnId}/receive`)),
      ).toBe(false)

      // Close and reopen for the same reason as Create ASN above — the stale "quantity positive"
      // alert would otherwise fail `submitInventoryDialog`'s own pre-submit no-field-errors check.
      await receiveDialog.getByRole('button', { name: 'Anuluj' }).click()
      await expect(receiveDialog).toBeHidden({ timeout: 10_000 })

      // Receive the line for real so a putaway task exists for the next assertion.
      await page.getByRole('button', { name: /Open actions|Otwórz akcje/i }).first().click()
      await page.getByRole('menuitem', { name: 'Przyjmij pozycję' }).click()
      receiveDialog = page.getByRole('dialog').filter({ hasText: 'Przyjmij pozycję ASN' }).first()
      await expect(receiveDialog).toBeVisible()
      await receiveDialog.getByTestId('receive-asn-qty').fill('5')
      const receiveResponse = await submitInventoryDialog(page, receiveDialog, {
        submitTestId: 'receive-asn-submit',
        apiPath: `/api/wms/asns/${asnId}/receive`,
      })
      expect(receiveResponse.ok()).toBeTruthy()
      await expect(receiveDialog).toBeHidden({ timeout: 10_000 })

      // Complete putaway: a nonpositive confirmed quantity, submitted with Ctrl+Enter, surfaces a translated error.
      await Promise.all([waitForWmsMutationAccess(page), page.goto('/backend/wms/putaway')])
      const putawayRow = page.getByRole('row').filter({ hasText: stagingCode }).first()
      await expect(putawayRow).toBeVisible({ timeout: 15_000 })
      await putawayRow.getByRole('button', { name: /Open actions|Otwórz akcje/i }).click()
      await page.getByRole('menuitem', { name: 'Zakończ' }).click()

      let putawayDialog = page.getByRole('dialog').filter({ hasText: 'Zakończ rozlokowanie' }).first()
      await expect(putawayDialog).toBeVisible()
      await waitForDialogSubmitReady(page, putawayDialog, 'complete-putaway-submit')
      const invalidConfirmedQtyInput = putawayDialog.getByTestId('complete-putaway-qty')
      await invalidConfirmedQtyInput.fill('0')
      await invalidConfirmedQtyInput.press('Control+Enter')
      await expect(putawayDialog.getByText('Potwierdzona ilość musi być większa od 0.')).toBeVisible()
      await expect(putawayDialog.getByText(/Too small/)).toHaveCount(0)
      expect(
        postRequests.some(
          (url) => url.includes('/api/wms/putaway-tasks/') && url.includes('/complete'),
        ),
      ).toBe(false)

      // Close and reopen for the same reason as above, then complete the task for real so
      // teardown can delete the ASN cleanly.
      await putawayDialog.getByRole('button', { name: 'Anuluj' }).click()
      await expect(putawayDialog).toBeHidden({ timeout: 10_000 })

      await putawayRow.getByRole('button', { name: /Open actions|Otwórz akcje/i }).click()
      await page.getByRole('menuitem', { name: 'Zakończ' }).click()
      putawayDialog = page.getByRole('dialog').filter({ hasText: 'Zakończ rozlokowanie' }).first()
      await expect(putawayDialog).toBeVisible()
      await putawayDialog.getByTestId('complete-putaway-qty').fill('5')
      await selectLocationComboboxOption(
        page,
        putawayDialog,
        'Wybierz docelową lokalizację',
        binCode,
      )
      const completeResponse = await submitInventoryDialog(page, putawayDialog, {
        submitTestId: 'complete-putaway-submit',
        apiPath: '/api/wms/putaway-tasks/',
      })
      expect(completeResponse.url()).toContain('/complete')
      expect(completeResponse.ok()).toBeTruthy()
      await expect(putawayDialog).toBeHidden({ timeout: 10_000 })
    } finally {
      await cleanup()
    }
  })

  test('resets staging on warehouse change and shows a stale staging choice inline', async ({ page, fixtureLifecycle }) => {
    test.slow()
    const request = fixtureLifecycle.request
    const token = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId, tenantId } = getTokenScope(token)
    const suffix = randomUUID().slice(0, 8)
    const warehouseA = `Inbound A ${suffix}`
    const warehouseB = `Inbound B ${suffix}`
    const stagingA = `ST-A-${suffix}`
    const stagingB = `ST-B-${suffix}`
    const dockB = `DOCK-B-${suffix}`
    const variantSku = `ASN-ST-V-${suffix}`
    const asnPath = '/api/wms/asns'
    const warehousePath = '/api/wms/warehouses'
    const locationPath = '/api/wms/locations'
    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, tenantId, 'admin', [
      'wms.view',
      'wms.manage_asn',
      'wms.manage_warehouses',
      'wms.manage_locations',
    ])
    const fixtures: Array<{ path: string; id: string }> = []
    let productId: string | null = null
    const cleanup = fixtureLifecycle.registerCleanup(async () => {
      try {
        for (const { path, id } of fixtures.reverse()) {
          await deleteGeneralEntityIfExists(request, token, path, id)
        }
        await deleteCatalogProductIfExists(request, token, productId)
      } finally {
        await restoreAdminAcl()
      }
    })
    const createFixture = async (path: string, data: Record<string, unknown>) => {
      const id = await createCrudFixture(request, token, path, { organizationId, tenantId, ...data })
      fixtures.push({ path, id })
      return id
    }

    try {
      productId = await createProductFixture(request, token, {
        title: `Inbound staging ${suffix}`,
        sku: `ASN-ST-P-${suffix}`,
      })
      await createVariantFixture(request, token, { productId, name: `Staging variant ${suffix}`, sku: variantSku })
      const warehouseAId = await createFixture(warehousePath, {
        name: warehouseA, code: `ASN-A-${suffix}`, isActive: true,
      })
      const warehouseBId = await createFixture(warehousePath, {
        name: warehouseB, code: `ASN-B-${suffix}`, isActive: true,
      })
      await createFixture(locationPath, {
        warehouseId: warehouseAId, code: stagingA, type: 'staging', isActive: true,
      })
      const stagingBId = await createFixture(locationPath, {
        warehouseId: warehouseBId, code: stagingB, type: 'staging', isActive: true,
      })
      await createFixture(locationPath, {
        warehouseId: warehouseBId, code: dockB, type: 'dock', isActive: true,
      })

      await login(page, 'admin')
      await setWmsLocale(page, 'en')
      await Promise.all([waitForWmsMutationAccess(page), page.goto('/backend/wms/asns')])
      await page.getByRole('button', { name: 'Create ASN', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Create ASN', exact: true })
      const stagingInput = dialog.getByPlaceholder('Optional staging/dock', { exact: true })

      await fillCombobox(page, 'Select warehouse', warehouseA, { scope: dialog })
      await fillCombobox(page, 'Search variant or SKU', variantSku, { scope: dialog })
      await fillCombobox(page, 'Optional staging/dock', stagingA, { scope: dialog })
      await fillCombobox(page, 'Select warehouse', warehouseB, { scope: dialog })
      await expect(stagingInput).toHaveValue('')
      await expect(dialog.getByPlaceholder('Search variant or SKU', { exact: true })).toHaveValue(variantSku)

      await fillCombobox(page, 'Optional staging/dock', stagingB, { scope: dialog })
      const reclassified = await apiRequest(request, 'PUT', locationPath, {
        token,
        data: { id: stagingBId, type: 'bin' },
      })
      expect(reclassified.ok()).toBe(true)

      const response = await submitInventoryDialog(page, dialog, {
        submitTestId: 'create-asn-submit',
        apiPath: asnPath,
      })
      const body = await response.json() as { id?: string; error?: string }
      if (body.id) fixtures.push({ path: asnPath, id: body.id })
      expect(response.status()).toBe(422)
      expect(body.error).toBe('invalid_staging_location')
      await expect(dialog.getByRole('alert')).toHaveText('Choose a staging or dock location.')

      await fillCombobox(page, 'Optional staging/dock', dockB, { scope: dialog })
      await expect(dialog.getByRole('alert')).toHaveCount(0)
    } finally {
      await cleanup()
    }
  })

  test('shows translated validation errors for an empty Create ASN submission (German)', async ({
    page,
    fixtureLifecycle,
  }) => {
    const request = fixtureLifecycle.request
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      ['wms.view', 'wms.manage_asn'],
    )

    const postRequests: string[] = []

    const cleanup = fixtureLifecycle.registerCleanup(restoreAdminAcl)

    try {
      await login(page, 'admin')
      await setWmsLocale(page, 'de')
      page.on('request', (req) => {
        if (req.method() === 'POST') postRequests.push(req.url())
      })

      await Promise.all([waitForWmsMutationAccess(page), page.goto('/backend/wms/asns')])
      await page.getByRole('button', { name: 'Lieferavis erstellen' }).first().click()

      const createDialog = page.getByRole('dialog').filter({ hasText: 'Lieferavis erstellen' }).first()
      await expect(createDialog).toBeVisible()

      // See the Polish test above for why the first submit on a freshly opened dialog is
      // wrapped in `toPass`: it races the ASN mutation-access resolution.
      await expect(async () => {
        await createDialog.getByTestId('create-asn-submit').click()
        await expect(createDialog.getByText('Wählen Sie ein Lager aus.')).toBeVisible({ timeout: 3_000 })
      }).toPass({ timeout: 20_000 })
      await expect(createDialog.getByText('Wählen Sie eine Variante aus.')).toBeVisible()
      await expect(createDialog.getByText('Invalid UUID')).toHaveCount(0)
      await expect(createDialog.getByText(/Too small/)).toHaveCount(0)
      expect(postRequests.some((url) => url.includes('/api/wms/asns'))).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test('purgeReceivedAsnFixture cleans up a received ASN even through an already-closed request context', async ({
    request: bodyRequest,
    fixtureLifecycle,
  }) => {
    const request = fixtureLifecycle.request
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
        'wms.manage_asn',
        'wms.manage_putaway',
        'wms.receive_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let binId: string | null = null
    let profileId: string | null = null
    let asnId: string | null = null

    const cleanup = fixtureLifecycle.registerCleanup(async () => {
      try {
        if (asnId) {
          await purgeReceivedAsnFixture(request, adminToken, { asnId })
        }
        if (profileId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
        }
        if (binId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', binId)
        }
        if (stagingId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
        }
        if (warehouseId) {
          await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        }
        if (productId) {
          await deleteCatalogProductIfExists(request, adminToken, productId)
        }
      } finally {
        await restoreAdminAcl()
      }
    })

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `P2 UI ASN teardown ${suffix}`,
        sku: `P2UI-TD-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `P2 UI Variant teardown ${suffix}`,
        sku: `P2UI-TD-V-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `P2-UI WH TD ${suffix}`,
        code: `P2T${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      stagingId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `STG-TD-${suffix}`,
        type: 'staging',
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      binId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-TD-${suffix}`,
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

      const asnCreate = await postAction<{ id?: string; lineIds?: string[] }>(
        request,
        adminToken,
        '/api/wms/asns',
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          expectedAt: new Date().toISOString(),
          referenceNumber: `ASN-TD-${suffix}`,
          status: 'in_transit',
          lines: [
            {
              catalogVariantId: variantId,
              expectedQty: 5,
              targetStagingLocationId: stagingId,
            },
          ],
        },
      )
      asnId = asnCreate.id ?? null
      const lineId = asnCreate.lineIds?.[0] ?? null
      expect(asnId).toBeTruthy()
      expect(lineId).toBeTruthy()

      // Receiving and completing putaway gives this ASN real receipt activity, so the
      // ordinary DELETE below returns 409 — the same path the English/Polish tests
      // exercise — forcing purgeReceivedAsnFixture into its DB-level purge branch.
      const receiveResult = await postAction<{ putawayTaskIds?: string[] }>(
        request,
        adminToken,
        `/api/wms/asns/${asnId}/receive`,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          lineId,
          receivedQty: 5,
          targetReceivedQty: 5,
          targetStagingLocationId: stagingId,
          qcStatus: 'passed',
          performedBy: scope.userId,
        },
      )
      const putawayTaskId = receiveResult.putawayTaskIds?.[0] ?? null
      expect(putawayTaskId).toBeTruthy()

      await postAction(request, adminToken, `/api/wms/putaway-tasks/${putawayTaskId}/complete`, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        confirmedQuantity: 5,
        targetLocationId: binId,
        performedBy: scope.userId,
      })

      // Reproduce the exact failure the review flagged: a request context Playwright
      // has already closed, so the first call inside purgeReceivedAsnFixture throws
      // `Target page, context or browser has been closed` instead of returning a
      // response.
      await bodyRequest.dispose()

      await purgeReceivedAsnFixture(bodyRequest, adminToken, { asnId: asnId! })

      const remainingAsns = await withClient((client) =>
        client.query<{ id: string }>('select id from wms_asns where id = $1', [asnId]),
      )
      expect(remainingAsns.rows.length, `ASN ${asnId} still present after teardown`).toBe(0)

      const remainingReceivingLines = await withClient((client) =>
        client.query<{ id: string }>('select id from wms_receiving_lines where asn_id = $1', [asnId]),
      )
      expect(
        remainingReceivingLines.rows.length,
        `Receiving lines for ASN ${asnId} still present after teardown`,
      ).toBe(0)

      const remainingTasks = await withClient((client) =>
        client.query<{ id: string }>(`select id from wms_putaway_tasks where metadata ->> 'asnId' = $1`, [asnId]),
      )
      expect(
        remainingTasks.rows.length,
        `Putaway tasks for ASN ${asnId} still present after teardown`,
      ).toBe(0)

      // purgeReceivedAsnFixture already purged every fixture row above through the
      // closed context; mark it cleaned so the outer `finally` below does not retry
      // the now-redundant (and already-closed-context-proof) ASN cleanup.
      asnId = null
    } finally {
      await cleanup()
    }
  })
})
