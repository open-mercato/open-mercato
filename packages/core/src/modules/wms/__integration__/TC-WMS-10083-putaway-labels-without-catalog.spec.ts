import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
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
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const PASSWORD = 'QaValid1!Pass'

async function loginWithCredentials(page: Page, email: string, token: string): Promise<void> {
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  const { tenantId, organizationId } = getTokenScope(token)
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' },
    { name: 'om_selected_org', value: organizationId, url: baseUrl, sameSite: 'Lax' },
  ])
  const form = new URLSearchParams({ email, password: PASSWORD })
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `POST /api/auth/login returned ${response.status()}`).toBe(true)
}

/**
 * TC-WMS-10083: a WMS-only user (no catalog features) sees the source location code in the putaway queue.
 */
test.describe('TC-WMS-10083: putaway queue labels without catalog access', () => {
  test('shows the source location code for a user without catalog features', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.manage_asn',
      'wms.receive_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let stagingId: string | null = null
    let profileId: string | null = null
    let asnId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const stagingCode = `STG-${suffix}`

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `Putaway labels ${suffix}`,
        sku: `PL-P-${suffix}`,
      })
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `Putaway labels variant ${suffix}`,
        sku: `PL-V-${suffix}`,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `Putaway labels WH ${suffix}`,
        code: `PL${suffix}`,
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
      const asn = await postAction<{ id?: string; lineIds?: string[] }>(request, adminToken, '/api/wms/asns', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        expectedAt: new Date().toISOString(),
        referenceNumber: `ASN-PL-${suffix}`,
        status: 'in_transit',
        lines: [{ catalogVariantId: variantId, expectedQty: 3, targetStagingLocationId: stagingId }],
      })
      asnId = asn.id ?? null
      const lineId = asn.lineIds?.[0] ?? null
      expect(lineId).toBeTruthy()
      const receipt = await postAction<{ ok?: boolean; putawayTaskIds?: string[] }>(
        request,
        adminToken,
        `/api/wms/asns/${asnId}/receive`,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          lineId,
          receivedQty: 3,
          targetReceivedQty: 3,
          targetStagingLocationId: stagingId,
          qcStatus: 'passed',
          performedBy: scope.userId,
        },
      )
      expect(receipt.putawayTaskIds?.length).toBe(1)

      roleId = await createRoleFixture(request, superadminToken, {
        tenantId: scope.tenantId,
        name: `QA WMS Putaway ${suffix}`,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['wms.view', 'wms.manage_putaway'],
      })
      const email = `wms-putaway-${suffix}@test.invalid`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password: PASSWORD,
        organizationId: scope.organizationId,
        roles: [roleId],
        name: `QA WMS Putaway ${suffix}`,
      })

      const catalogLookups: string[] = []
      const labelLookups: string[] = []
      page.on('request', (req) => {
        if (req.url().includes('/api/catalog/variants')) catalogLookups.push(req.url())
        if (req.url().includes('/api/wms/catalog-variant-labels')) labelLookups.push(req.url())
      })

      await loginWithCredentials(page, email, adminToken)
      await page.goto('/backend/wms/putaway', { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('heading', { level: 1, name: /Putaway/i })).toBeVisible({ timeout: 20_000 })

      const taskRow = page.getByRole('row').filter({ hasText: stagingCode })
      await expect(taskRow).toHaveCount(1, { timeout: 20_000 })
      await expect(taskRow).toContainText(`PL-V-${suffix}`)
      expect(catalogLookups).toEqual([])
      expect(labelLookups.some((url) => url.includes(variantId))).toBe(true)
      expect(labelLookups.some((url) => url.includes(stagingId!))).toBe(false)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      if (asnId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/asns', asnId)
      if (profileId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      if (stagingId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', stagingId)
      if (warehouseId) await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      if (productId) await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
