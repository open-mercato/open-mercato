import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  createVariantFixture,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  deleteInventoryImportFixtures,
  ensureRoleFeatures,
  fetchBalance,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type ImportValidationResponse = {
  ok?: boolean
  importBatchId?: string
  summary?: {
    totalRows?: number
    validRows?: number
    errorRows?: number
  }
  rows?: Array<{
    rowNumber?: number
    status?: string
    resolved?: {
      warehouseId?: string
      locationId?: string
      catalogVariantId?: string
      quantity?: number
      delta?: number
    }
  }>
}

type ImportApplyResponse = {
  ok?: boolean
  summary?: {
    applied?: number
    skipped?: number
    failed?: number
  }
  rows?: Array<{ rowNumber?: number; status?: string; movementId?: string; error?: string }>
}

test.describe('TC-WMS-025: Inventory CSV import API', () => {
  test('requires auth for template download', async ({ request }) => {
    const baseUrl = process.env.BASE_URL?.trim() || 'http://localhost:3000'
    const response = await request.get(`${baseUrl}/api/wms/inventory/import/template`)
    expect(response.status()).toBe(401)
  })

  test('denies import routes without wms.import feature', async ({ request }) => {
    const employeeToken = await getAuthToken(request, 'employee')
    const scope = getTokenScope(employeeToken)

    const validateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
      token: employeeToken,
      data: {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        rows: [{ warehouseCode: 'X', locationCode: 'Y', sku: 'Z', quantity: '1' }],
      },
    })
    expect(validateResponse.status()).toBe(403)

    const templateResponse = await apiRequest(request, 'GET', '/api/wms/inventory/import/template', {
      token: employeeToken,
    })
    expect(templateResponse.status()).toBe(403)
  })

  test('returns CSV template for authorized users', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'GET', '/api/wms/inventory/import/template', {
      token: adminToken,
    })
    expect(response.ok()).toBeTruthy()
    const body = await response.text()
    expect(body).toContain('warehouse_code,location_code,sku,quantity')
  })

  test('validates, applies import rows, and rejects tampered delta', async ({ request }) => {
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
        'wms.import',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-025 Import ${suffix}`,
        sku: `TCW25-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-025 Variant ${suffix}`,
        sku: `TCW25-V-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-025 Warehouse ${suffix}`,
        code: `TCW25W${suffix}`,
        city: 'Krakow',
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
        isActive: true,
      })

      const validateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          csv: [
            'warehouse_code,location_code,sku,quantity,remarks; receiving; counted; checked; ready',
            `TCW25W${suffix},BIN-${suffix},TCW25-V-${suffix},25,"opening count, verified"`,
          ].join('\n'),
        },
      })
      expect(validateResponse.ok(), `validate failed: ${validateResponse.status()}`).toBeTruthy()
      const validation = (await readJsonSafe<ImportValidationResponse>(validateResponse)) ?? {}
      expect(validation.ok).toBe(true)
      expect(validation.importBatchId).toBeTruthy()
      const resolved = validation.rows?.[0]?.resolved
      expect(resolved?.delta).toBe(25)

      const applyResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          importBatchId: validation.importBatchId,
          continueOnError: true,
          rows: [
            {
              rowNumber: 1,
              warehouseId: resolved?.warehouseId,
              locationId: resolved?.locationId,
              catalogVariantId: resolved?.catalogVariantId,
              quantity: resolved?.quantity,
              delta: resolved?.delta,
            },
          ],
        },
      })
      expect(applyResponse.ok(), `apply failed: ${applyResponse.status()}`).toBeTruthy()
      const applyResult = (await readJsonSafe<ImportApplyResponse>(applyResponse)) ?? {}
      expect(applyResult.summary?.applied).toBe(1)

      const balance = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBe(25)

      const duplicateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: {
          ...scope,
          importBatchId: randomUUID(),
          rows: [
            { ...resolved, rowNumber: 1, quantity: 3, delta: 3 },
            { ...resolved, rowNumber: 1, quantity: 7, delta: 7 },
          ],
        },
      })
      expect(duplicateResponse.status()).toBe(400)
      expect(await readJsonSafe(duplicateResponse)).toMatchObject({
        details: [{ code: 'custom', path: ['rows', 1, 'rowNumber'] }],
      })
      const balanceAfterDuplicate = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balanceAfterDuplicate?.quantity_on_hand)).toBe(25)

      const retryApplyResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          importBatchId: validation.importBatchId,
          continueOnError: true,
          rows: [
            {
              rowNumber: 1,
              warehouseId: resolved?.warehouseId,
              locationId: resolved?.locationId,
              catalogVariantId: resolved?.catalogVariantId,
              quantity: resolved?.quantity,
              delta: resolved?.delta,
            },
          ],
        },
      })
      expect(retryApplyResponse.ok(), `retry apply failed: ${retryApplyResponse.status()}`).toBeTruthy()
      const retryApplyResult = (await readJsonSafe<ImportApplyResponse>(retryApplyResponse)) ?? {}
      expect(retryApplyResult.rows?.[0]?.movementId).toBeTruthy()
      expect(retryApplyResult.rows?.[0]?.movementId).toBe(applyResult.rows?.[0]?.movementId)
      const balanceAfterRetry = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balanceAfterRetry?.quantity_on_hand)).toBe(25)

      // Regression check for #4105: importing a smaller quantity on top of an
      // existing balance must add to it, not reconcile the balance down to it.
      const secondValidateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          rows: [
            {
              warehouseCode: `TCW25W${suffix}`,
              locationCode: `BIN-${suffix}`,
              sku: `TCW25-V-${suffix}`,
              quantity: '5',
            },
          ],
        },
      })
      expect(secondValidateResponse.ok(), `second validate failed: ${secondValidateResponse.status()}`).toBeTruthy()
      const secondValidation = (await readJsonSafe<ImportValidationResponse>(secondValidateResponse)) ?? {}
      const secondResolved = secondValidation.rows?.[0]?.resolved
      expect(secondResolved?.delta).toBe(5)

      const secondApplyResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          importBatchId: secondValidation.importBatchId,
          continueOnError: true,
          rows: [
            {
              rowNumber: 1,
              warehouseId: secondResolved?.warehouseId,
              locationId: secondResolved?.locationId,
              catalogVariantId: secondResolved?.catalogVariantId,
              quantity: secondResolved?.quantity,
              delta: secondResolved?.delta,
            },
          ],
        },
      })
      expect(secondApplyResponse.ok(), `second apply failed: ${secondApplyResponse.status()}`).toBeTruthy()

      const balanceAfterSecondImport = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balanceAfterSecondImport?.quantity_on_hand)).toBe(30)

      // Reconcile mode (opt-in checkbox) restores the pre-#4105 opening-balance semantics:
      // quantity is the absolute target balance, so it can reduce existing stock and warns.
      const reconcileValidateResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          mode: 'reconcile',
          rows: [
            {
              warehouseCode: `TCW25W${suffix}`,
              locationCode: `BIN-${suffix}`,
              sku: `TCW25-V-${suffix}`,
              quantity: '20',
            },
          ],
        },
      })
      expect(
        reconcileValidateResponse.ok(),
        `reconcile validate failed: ${reconcileValidateResponse.status()}`,
      ).toBeTruthy()
      const reconcileValidation = (await readJsonSafe<ImportValidationResponse>(reconcileValidateResponse)) ?? {}
      const reconcileRow = reconcileValidation.rows?.[0]
      expect(reconcileRow?.status).toBe('warning')
      expect(reconcileRow?.resolved?.delta).toBe(-10)

      const reconciliation = {
        rowNumber: 1,
        warehouseId: reconcileRow?.resolved?.warehouseId,
        locationId: reconcileRow?.resolved?.locationId,
        catalogVariantId: reconcileRow?.resolved?.catalogVariantId,
        quantity: reconcileRow?.resolved?.quantity,
        delta: reconcileRow?.resolved?.delta,
      }
      const applyReconciliation = (row: typeof reconciliation) => apiRequest(
        request, 'POST', '/api/wms/inventory/import/apply', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            importBatchId: reconcileValidation.importBatchId,
            continueOnError: true,
            mode: 'reconcile',
            rows: [row],
          },
        },
      )
      const reconcileApplyResponse = await applyReconciliation(reconciliation)
      expect(reconcileApplyResponse.ok(), `reconcile apply failed: ${reconcileApplyResponse.status()}`).toBeTruthy()
      const reconcileResult = await readJsonSafe<ImportApplyResponse>(reconcileApplyResponse)
      const reconcileMovementId = reconcileResult?.rows?.[0]?.movementId
      expect(reconcileMovementId).toBeTruthy()

      const staleRetry = await applyReconciliation(reconciliation)
      expect(staleRetry.status()).toBe(400)
      expect(await readJsonSafe(staleRetry)).toMatchObject({ error: 'import_delta_tampering' })

      const revalidatedRetry = await applyReconciliation({ ...reconciliation, delta: 0 })
      expect(revalidatedRetry.status()).toBe(200)
      expect(await readJsonSafe<ImportApplyResponse>(revalidatedRetry)).toMatchObject({
        ok: true,
        rows: [{ status: 'applied', movementId: reconcileMovementId }],
      })
      const editedRetry = await applyReconciliation({ ...reconciliation, quantity: 10 })
      expect(editedRetry.status()).toBe(200)
      expect(await readJsonSafe<ImportApplyResponse>(editedRetry)).toMatchObject({
        ok: false,
        rows: [{ status: 'failed', error: 'import_row_replay_mismatch' }],
      })

      const balanceAfterReconcile = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balanceAfterReconcile?.quantity_on_hand)).toBe(20)

      const tamperedResponse = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          importBatchId: randomUUID(),
          continueOnError: true,
          rows: [
            {
              rowNumber: 1,
              warehouseId: resolved?.warehouseId,
              locationId: resolved?.locationId,
              catalogVariantId: resolved?.catalogVariantId,
              quantity: 25,
              delta: 999,
            },
          ],
        },
      })
      expect(tamperedResponse.status()).toBe(400)
      const tamperedBody = await readJsonSafe<{ error?: string }>(tamperedResponse)
      expect(tamperedBody?.error).toBe('import_delta_tampering')
    } finally {
      try {
        await deleteInventoryImportFixtures(request, adminToken, { productId, warehouseId, locationId, variantId })
      } finally {
        await restoreAdminAcl()
      }
    }
  })

  test('queues a large import, reports per-row outcomes, and reuses an identical job', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const stamp = randomUUID().slice(0, 8)
    const importBatchId = randomUUID()
    const path = '/api/wms/inventory/import/apply'
    const progressIds = new Set<string>()
    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null
    let other: Awaited<ReturnType<typeof createMinimalRoleUser>> | undefined

    try {
      productId = await createProductFixture(request, token, { title: `Import job ${stamp}`, sku: `IMPORT-${stamp}` })
      variantId = await createVariantFixture(request, token, {
        productId, name: `Import job variant ${stamp}`, sku: `IMPORT-V-${stamp}`,
      })
      warehouseId = await createCrudFixture(request, token, '/api/wms/warehouses', {
        ...scope, name: `Import warehouse ${stamp}`, code: `IMPORT-W-${stamp}`, timezone: 'UTC', isActive: true,
      })
      locationId = await createCrudFixture(request, token, '/api/wms/locations', {
        ...scope, warehouseId, code: `BIN-${stamp}`, type: 'bin', isActive: true,
      })

      const first = { rowNumber: 1, warehouseId, locationId, catalogVariantId: variantId, quantity: 3, delta: 3 }
      const payload = {
        ...scope,
        importBatchId,
        continueOnError: true,
        rows: [first, ...Array.from({ length: 99 }, (_, index) => ({ ...first, rowNumber: index + 2, delta: 0, quantity: 0 }))],
      }
      const submit = async (data: typeof payload) => {
        const response = await apiRequest(request, 'POST', `${path}?async=1`, { token, data })
        expect(response.status()).toBe(202)
        const body = await readJsonSafe<{ progressJobId?: string }>(response)
        const id = body?.progressJobId
        expect(id).toBeTruthy()
        progressIds.add(id!)
        return id!
      }

      const [id, simultaneous] = await Promise.all([submit(payload), submit(payload)])
      expect(simultaneous).toBe(id)
      const status = async (progressJobId: string) => {
        const response = await apiRequest(request, 'GET', `${path}?progressJobId=${progressJobId}`, { token })
        expect(response.status()).toBe(200)
        return readJsonSafe<{ status?: string; processedCount?: number; result?: ImportApplyResponse }>(response)
      }

      await expect.poll(() => status(id), { timeout: 25_000 }).toMatchObject({
        status: 'completed',
        processedCount: 100,
        result: { ok: true, summary: { applied: 1, skipped: 99, failed: 0 } },
      })
      expect(await submit(payload)).toBe(id)
      const applied = await status(id)
      const firstMovementId = applied?.result?.rows?.[0]?.movementId
      expect(firstMovementId).toBeTruthy()
      expect(toNumber((await fetchBalance(request, token, warehouseId, variantId))?.quantity_on_hand)).toBe(3)

      other = await createMinimalRoleUser(request, { label: 'wms-import-job-reader', features: ['wms.import'] })
      const hidden = await apiRequest(request, 'GET', `${path}?progressJobId=${id}`, { token: other.token })
      expect(hidden.status()).toBe(404)

      const edited = await submit({ ...payload, rows: [{ ...first, quantity: 4, delta: 4 }] })
      expect(edited).not.toBe(id)
      await expect.poll(() => status(edited), { timeout: 15_000 }).toMatchObject({
        status: 'completed',
        result: {
          ok: false,
          summary: { applied: 0, skipped: 0, failed: 1 },
          rows: [{ rowNumber: 1, status: 'failed', error: 'import_row_replay_mismatch' }],
        },
      })
      expect(toNumber((await fetchBalance(request, token, warehouseId, variantId))?.quantity_on_hand)).toBe(3)
    } finally {
      await other?.cleanup()
      if (progressIds.size) {
        await withClient((client) => client.query(
          'delete from progress_jobs where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3 and job_type = $4 and status in ($5, $6, $7)',
          [[...progressIds], scope.tenantId, scope.organizationId, 'wms.inventory.import', 'completed', 'failed', 'cancelled'],
        ))
      }
      await deleteInventoryImportFixtures(request, token, { productId, warehouseId, locationId, variantId })
    }
  })

  test('serializes two concurrent applies for the same row so an edited retry cannot double stock', async ({ request }) => {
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
        'wms.import',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-025 Conc ${suffix}`,
        sku: `TCW25-CP-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-025 Conc Variant ${suffix}`,
        sku: `TCW25-CV-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-025 Conc Warehouse ${suffix}`,
        code: `TCW25CW${suffix}`,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-C-${suffix}`,
        type: 'bin',
        isActive: true,
      })

      const importBatchId = randomUUID()
      const buildApplyData = (quantity: number) => ({
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        importBatchId,
        continueOnError: true,
        rows: [
          {
            rowNumber: 1,
            warehouseId,
            locationId,
            catalogVariantId: variantId,
            quantity,
            delta: quantity,
          },
        ],
      })

      // Simulates a failed apply retried with an edited CSV: two requests for the same
      // importBatchId/rowNumber racing with different quantities for the same bucket.
      const [first, second] = await Promise.all([
        apiRequest(request, 'POST', '/api/wms/inventory/import/apply', { token: adminToken, data: buildApplyData(11) }),
        apiRequest(request, 'POST', '/api/wms/inventory/import/apply', { token: adminToken, data: buildApplyData(17) }),
      ])

      expect(first.ok(), `first apply failed: ${first.status()}`).toBeTruthy()
      expect(second.ok(), `second apply failed: ${second.status()}`).toBeTruthy()
      const firstResult = (await readJsonSafe<ImportApplyResponse>(first)) ?? {}
      const secondResult = (await readJsonSafe<ImportApplyResponse>(second)) ?? {}

      const rowResults = [firstResult.rows?.[0], secondResult.rows?.[0]]
      expect(rowResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'applied', movementId: expect.any(String) }),
        expect.objectContaining({ status: 'failed', error: 'import_row_replay_mismatch' }),
      ]))

      const balance = await fetchBalance(request, adminToken, warehouseId!, variantId)
      const appliedQuantity = toNumber(balance?.quantity_on_hand)
      expect(
        [11, 17],
        `balance must equal exactly one of the two racing deltas, got ${appliedQuantity}`,
      ).toContain(appliedQuantity)

      const movementCount = await withClient((client) =>
        client.query<{ count: number }>(
          `select count(*)::int as count
           from wms_inventory_movements
           where organization_id = $1
             and tenant_id = $2
             and deleted_at is null
             and reference_type = 'manual'
             and metadata->>'importBatchId' = $3
             and metadata->>'importRowNumber' = '1'`,
          [scope.organizationId, scope.tenantId, importBatchId],
        ),
      )
      expect(movementCount.rows[0]?.count).toBe(1)
    } finally {
      try {
        await deleteInventoryImportFixtures(request, adminToken, { productId, warehouseId, locationId, variantId })
      } finally {
        await restoreAdminAcl()
      }
    }
  })

  test('replays an identical retry with more than 4 fractional digits instead of reporting a mismatch', async ({ request }) => {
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
        'wms.import',
      ],
    )

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let variantId: string | null = null

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-025 Frac ${suffix}`,
        sku: `TCW25-FP-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-025 Frac Variant ${suffix}`,
        sku: `TCW25-FV-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-025 Frac Warehouse ${suffix}`,
        code: `TCW25FW${suffix}`,
        city: 'Krakow',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-F-${suffix}`,
        type: 'bin',
        isActive: true,
      })

      const applyData = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        importBatchId: randomUUID(),
        continueOnError: true,
        rows: [
          {
            rowNumber: 1,
            warehouseId,
            locationId,
            catalogVariantId: variantId,
            quantity: 1.00145,
            delta: 1.00145,
          },
        ],
      }

      const firstApply = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: applyData,
      })
      expect(firstApply.ok(), `first apply failed: ${firstApply.status()}`).toBeTruthy()
      const firstResult = (await readJsonSafe<ImportApplyResponse>(firstApply)) ?? {}
      expect(firstResult.rows?.[0]).toMatchObject({ rowNumber: 1, status: 'applied' })
      const firstMovementId = firstResult.rows?.[0]?.movementId
      expect(firstMovementId).toBeTruthy()

      const retryApply = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: applyData,
      })
      expect(retryApply.ok(), `retry apply failed: ${retryApply.status()}`).toBeTruthy()
      const retryResult = (await readJsonSafe<ImportApplyResponse>(retryApply)) ?? {}
      expect(retryResult.rows?.[0]).toMatchObject({
        rowNumber: 1,
        status: 'applied',
        movementId: firstMovementId,
      })

      const zeroRow = { ...applyData.rows[0], quantity: 0, delta: 0 }
      const editedToZero = await apiRequest(request, 'POST', '/api/wms/inventory/import/apply', {
        token: adminToken,
        data: { ...applyData, rows: [zeroRow, { ...zeroRow, rowNumber: 2 }] },
      })
      expect(editedToZero.status()).toBe(200)
      expect(await readJsonSafe<ImportApplyResponse>(editedToZero)).toMatchObject({
        ok: false,
        summary: { applied: 0, skipped: 1, failed: 1 },
        rows: [
          { rowNumber: 1, status: 'failed', error: 'import_row_replay_mismatch' },
          { rowNumber: 2, status: 'skipped' },
        ],
      })

      const balance = await fetchBalance(request, adminToken, warehouseId!, variantId)
      expect(toNumber(balance?.quantity_on_hand)).toBeCloseTo(1.0015, 4)
    } finally {
      try {
        await deleteInventoryImportFixtures(request, adminToken, { productId, warehouseId, locationId, variantId })
      } finally {
        await restoreAdminAcl()
      }
    }
  })

  test('rejects import payloads outside organization scope', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)

    const response = await apiRequest(request, 'POST', '/api/wms/inventory/import/validate', {
      token: adminToken,
      data: {
        organizationId: randomUUID(),
        tenantId: scope.tenantId,
        rows: [{ warehouseCode: 'X', locationCode: 'Y', sku: 'Z', quantity: '1' }],
      },
    })

    expect(response.status()).toBe(403)
  })
})
