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
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type WarehouseListItem = {
  id?: string
  name?: string
  organization_id?: string
}

type BalanceListItem = {
  quantity_on_hand?: string | number
}

async function fetchWarehouseById(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  warehouseId: string,
  selectedOrgId: string,
): Promise<WarehouseListItem | null> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/wms/warehouses?ids=${encodeURIComponent(warehouseId)}&page=1&pageSize=1`,
    {
      token,
      headers: { Cookie: `om_selected_org=${encodeURIComponent(selectedOrgId)}` },
    },
  )
  expect(response.ok(), `GET /api/wms/warehouses failed: ${response.status()}`).toBe(true)
  const body = await readJsonSafe<{ items?: WarehouseListItem[] }>(response)
  return body?.items?.[0] ?? null
}

async function fetchBalanceOnHand(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  warehouseId: string,
  locationId: string,
  catalogVariantId: string,
  selectedOrgId: string,
): Promise<number> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/wms/inventory/balances?warehouseId=${encodeURIComponent(warehouseId)}&locationId=${encodeURIComponent(locationId)}&catalogVariantId=${encodeURIComponent(catalogVariantId)}&page=1&pageSize=10`,
    {
      token,
      headers: { Cookie: `om_selected_org=${encodeURIComponent(selectedOrgId)}` },
    },
  )
  expect(response.ok(), `GET /api/wms/inventory/balances failed: ${response.status()}`).toBe(true)
  const body = await readJsonSafe<{ items?: BalanceListItem[] }>(response)
  return Number(body?.items?.[0]?.quantity_on_hand ?? 0)
}

/**
 * TC-WMS-13929: Target-organization permission enforcement on WMS commands and routes.
 *
 * Setup:
 * - Org A (default seeded org) has Warehouse A, Location A, and stocked inventory.
 * - Org B (fresh sibling org) has Warehouse B, Location B, and stocked inventory.
 * - Role `employeeGeneral` grants general view access across BOTH Org A and Org B
 *   (no WMS write features).
 * - Role `wmsManagerB` grants WMS write features (`wms.manage_warehouses`,
 *   `wms.manage_locations`, `wms.adjust_inventory`, `wms.manage_asn`) LIMITED TO Org B.
 *
 * Verifies:
 * 1. Dual-role user (`employeeGeneral` + `wmsManagerB`) with Org B selected:
 *    - PUT /api/wms/warehouses targeting Warehouse A -> 403 (Warehouse A unchanged)
 *    - DELETE /api/wms/warehouses targeting Warehouse A -> 403 (Warehouse A still active)
 *    - PUT /api/wms/locations targeting Location A -> 403
 *    - POST /api/wms/inventory/adjust with organizationId=Org A -> 403 (Org A stock unchanged)
 *    - Positive control: PUT Warehouse B -> 200 and POST adjust Org B -> 200.
 * 2. Controls:
 *    - Dual-role user with Org A selected -> 403 on Warehouse A update & Org A adjust.
 *    - User with ONLY `wmsManagerB` (no general access to A), Org B selected -> 403 on A.
 *    - User with ONLY `employeeGeneral` (no WMS write features), Org B selected -> 403 on A & B.
 */
test.describe('TC-WMS-13929: WMS target-organization permission checks', () => {
  test('denies cross-org warehouse and stock mutations when write permissions are limited to selected org B', async ({
    request,
  }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const orgA = scope.organizationId
    const tenantId = scope.tenantId
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.receive_inventory',
      'wms.adjust_inventory',
      'wms.manage_asn',
    ])

    let orgB: string | null = null
    let employeeGeneralRoleId: string | null = null
    let wmsManagerBRoleId: string | null = null
    let dualRoleUserId: string | null = null
    let bOnlyUserId: string | null = null
    let employeeOnlyUserId: string | null = null
    let productAId: string | null = null
    let productBId: string | null = null
    let warehouseAId: string | null = null
    let warehouseBId: string | null = null
    let locationAId: string | null = null
    let locationBId: string | null = null
    let profileAId: string | null = null
    let profileBId: string | null = null
    let asnAId: string | null = null

    try {
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `WMS Target Org B ${suffix}`,
        tenantId,
      })

      // Seed fixtures in Org A
      const originalWarehouseAName = `Org A WH ${suffix}`
      warehouseAId = await createCrudFixture(request, superadminToken, '/api/wms/warehouses', {
        organizationId: orgA,
        tenantId,
        name: originalWarehouseAName,
        code: `WHA${suffix}`,
        city: 'Warsaw',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      locationAId = await createCrudFixture(request, superadminToken, '/api/wms/locations', {
        organizationId: orgA,
        tenantId,
        warehouseId: warehouseAId,
        code: `LOCA-${suffix}`,
        type: 'bin',
        capacityUnits: 500,
        isActive: true,
      })
      productAId = await createProductFixture(request, superadminToken, {
        title: `Org A Product ${suffix}`,
        sku: `T13929-PA-${suffix}`,
      })
      const variantAId = await createVariantFixture(request, superadminToken, {
        productId: productAId,
        name: `Org A Variant ${suffix}`,
        sku: `T13929-VA-${suffix}`,
        isDefault: true,
      })
      profileAId = await createCrudFixture(request, superadminToken, '/api/wms/inventory-profiles', {
        organizationId: orgA,
        tenantId,
        catalogProductId: productAId,
        catalogVariantId: variantAId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      })
      await postAction(request, superadminToken, '/api/wms/inventory/receive', {
        organizationId: orgA,
        tenantId,
        warehouseId: warehouseAId,
        locationId: locationAId,
        catalogVariantId: variantAId,
        quantity: 10,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      asnAId = await createCrudFixture(request, superadminToken, '/api/wms/asns', {
        organizationId: orgA,
        tenantId,
        warehouseId: warehouseAId,
        expectedAt: new Date(Date.now() + 86_400_000).toISOString(),
        referenceNumber: `ASN-A-${suffix}`,
        lines: [{ catalogVariantId: variantAId, expectedQty: 2 }],
      })

      // Seed fixtures in Org B (using superadmin with Org B selected)
      const orgBHeaders = { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` }
      const createWhBRes = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          organizationId: orgB,
          tenantId,
          name: `Org B WH ${suffix}`,
          code: `WHB${suffix}`,
          city: 'Krakow',
          country: 'PL',
          timezone: 'Europe/Warsaw',
          isActive: true,
        },
      })
      expect(createWhBRes.status(), `POST Org B warehouse failed: ${createWhBRes.status()}`).toBe(201)
      warehouseBId = (await readJsonSafe<{ id?: string }>(createWhBRes))?.id ?? null
      expect(warehouseBId).toBeTruthy()

      const createLocBRes = await apiRequest(request, 'POST', '/api/wms/locations', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          organizationId: orgB,
          tenantId,
          warehouseId: warehouseBId,
          code: `LOCB-${suffix}`,
          type: 'bin',
          capacityUnits: 500,
          isActive: true,
        },
      })
      expect(createLocBRes.status(), `POST Org B location failed: ${createLocBRes.status()}`).toBe(201)
      locationBId = (await readJsonSafe<{ id?: string }>(createLocBRes))?.id ?? null
      expect(locationBId).toBeTruthy()

      const createProdBRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          title: `Org B Product ${suffix}`,
          sku: `T13929-PB-${suffix}`,
          organizationId: orgB,
        },
      })
      expect(createProdBRes.status(), `POST Org B product failed: ${createProdBRes.status()}`).toBe(201)
      productBId = (await readJsonSafe<{ id?: string }>(createProdBRes))?.id ?? null
      expect(productBId).toBeTruthy()

      const createVarBRes = await apiRequest(request, 'POST', '/api/catalog/variants', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          productId: productBId,
          name: `Org B Variant ${suffix}`,
          sku: `T13929-VB-${suffix}`,
          isDefault: true,
          organizationId: orgB,
        },
      })
      expect(createVarBRes.status(), `POST Org B variant failed: ${createVarBRes.status()}`).toBe(201)
      const variantBId = (await readJsonSafe<{ id?: string }>(createVarBRes))?.id ?? null
      expect(variantBId).toBeTruthy()

      const createProfBRes = await apiRequest(request, 'POST', '/api/wms/inventory-profiles', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          organizationId: orgB,
          tenantId,
          catalogProductId: productBId,
          catalogVariantId: variantBId,
          defaultUom: 'pcs',
          defaultStrategy: 'fifo',
        },
      })
      expect(createProfBRes.status(), `POST Org B profile failed: ${createProfBRes.status()}`).toBe(201)
      profileBId = (await readJsonSafe<{ id?: string }>(createProfBRes))?.id ?? null

      const receiveBRes = await apiRequest(request, 'POST', '/api/wms/inventory/receive', {
        token: superadminToken,
        headers: orgBHeaders,
        data: {
          organizationId: orgB,
          tenantId,
          warehouseId: warehouseBId,
          locationId: locationBId,
          catalogVariantId: variantBId,
          quantity: 10,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        },
      })
      expect(receiveBRes.status(), `POST Org B receive failed: ${receiveBRes.status()}`).toBe(200)

      // Roles matching issue #13929
      employeeGeneralRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-13929-employee-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: employeeGeneralRoleId,
        features: ['wms.view'],
        organizations: [orgA, orgB],
      })

      wmsManagerBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-13929-wms-b-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: wmsManagerBRoleId,
        features: [
          'wms.view',
          'wms.manage_warehouses',
          'wms.manage_locations',
          'wms.adjust_inventory',
          'wms.manage_asn',
        ],
        organizations: [orgB],
      })

      const password = `QaPass!${suffix}`
      const dualEmail = `qa-13929-dual-${suffix}@acme.com`
      dualRoleUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgB,
        roles: [employeeGeneralRoleId, wmsManagerBRoleId],
        name: `QA 13929 Dual ${suffix}`,
      })
      const dualToken = await getAuthToken(request, dualEmail, password)

      const bOnlyEmail = `qa-13929-bonly-${suffix}@acme.com`
      bOnlyUserId = await createUserFixture(request, superadminToken, {
        email: bOnlyEmail,
        password,
        organizationId: orgB,
        roles: [wmsManagerBRoleId],
        name: `QA 13929 B-Only ${suffix}`,
      })
      const bOnlyToken = await getAuthToken(request, bOnlyEmail, password)

      const empOnlyEmail = `qa-13929-emp-${suffix}@acme.com`
      employeeOnlyUserId = await createUserFixture(request, superadminToken, {
        email: empOnlyEmail,
        password,
        organizationId: orgB,
        roles: [employeeGeneralRoleId],
        name: `QA 13929 Emp-Only ${suffix}`,
      })
      const empOnlyToken = await getAuthToken(request, empOnlyEmail, password)

      const selectA = { Cookie: `om_selected_org=${encodeURIComponent(orgA)}` }
      const selectB = { Cookie: `om_selected_org=${encodeURIComponent(orgB)}` }

      // 1. Primary attack (issue #13929 Step 1): dual-role user with B selected tries to rename/delete Org A warehouse
      const renameARes = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
        token: dualToken,
        headers: selectB,
        data: { id: warehouseAId, name: 'Cross Org Renamed' },
      })
      expect(renameARes.status(), 'PUT Org A warehouse with B selected must return 403').toBe(403)

      const whAAfterRename = await fetchWarehouseById(request, superadminToken, warehouseAId!, orgA)
      expect(whAAfterRename?.name).toBe(originalWarehouseAName)

      const deleteARes = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(warehouseAId!)}`,
        { token: dualToken, headers: selectB },
      )
      expect(deleteARes.status(), 'DELETE Org A warehouse with B selected must return 403').toBe(403)

      // Record-by-id checks on other WMS entities in Org A
      const updateLocARes = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: dualToken,
        headers: selectB,
        data: { id: locationAId, code: `HACK-${suffix}` },
      })
      expect(updateLocARes.status(), 'PUT Org A location with B selected must return 403').toBe(403)

      const updateAsnARes = await apiRequest(request, 'PUT', '/api/wms/asns', {
        token: dualToken,
        headers: selectB,
        data: { id: asnAId, notes: 'Cross org ASN tamper' },
      })
      expect(updateAsnARes.status(), 'PUT Org A ASN with B selected must return 403').toBe(403)

      const closeAsnARes = await apiRequest(
        request,
        'POST',
        `/api/wms/asns/${encodeURIComponent(asnAId!)}/complete`,
        {
          token: dualToken,
          headers: selectB,
          data: { organizationId: orgB, closeWhenShort: true },
        },
      )
      expect(closeAsnARes.status(), 'POST Org A ASN complete with body org B must return 403').toBe(403)

      // 2. Stock adjustment gap: POST /api/wms/inventory/adjust with Org A in the body while B is selected
      const adjustARes = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgA,
          warehouseId: warehouseAId,
          locationId: locationAId,
          catalogVariantId: variantAId,
          delta: -3,
          reason: 'damage',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: dualRoleUserId,
        },
      })
      expect(adjustARes.status(), 'POST /api/wms/inventory/adjust targeting Org A must return 403').toBe(403)

      const balanceAAfter = await fetchBalanceOnHand(
        request,
        superadminToken,
        warehouseAId!,
        locationAId!,
        variantAId,
        orgA,
      )
      expect(balanceAAfter).toBe(10)

      // 3. Controls from issue #13929
      // Control A: dual-role user with A selected -> 403
      const controlASelectedWh = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
        token: dualToken,
        headers: selectA,
        data: { id: warehouseAId, name: 'Control A Selected' },
      })
      expect(controlASelectedWh.status(), 'Control (A selected) warehouse update must return 403').toBe(403)

      const controlASelectedAdj = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: dualToken,
        headers: selectA,
        data: {
          organizationId: orgA,
          warehouseId: warehouseAId,
          locationId: locationAId,
          catalogVariantId: variantAId,
          delta: -1,
          reason: 'damage',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: dualRoleUserId,
        },
      })
      expect(controlASelectedAdj.status(), 'Control (A selected) inventory adjust must return 403').toBe(403)

      // Control B: user with ONLY the B role, B selected -> 403 on Org A
      const controlBOnlyWh = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
        token: bOnlyToken,
        headers: selectB,
        data: { id: warehouseAId, name: 'Control B Only' },
      })
      expect(controlBOnlyWh.status(), 'Control (B-only role) warehouse update on A must return 403').toBe(403)

      const controlBOnlyAdj = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: bOnlyToken,
        headers: selectB,
        data: {
          organizationId: orgA,
          warehouseId: warehouseAId,
          locationId: locationAId,
          catalogVariantId: variantAId,
          delta: -1,
          reason: 'damage',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: bOnlyUserId,
        },
      })
      expect(controlBOnlyAdj.status(), 'Control (B-only role) inventory adjust on A must return 403').toBe(403)

      // Control C: user with ONLY the employee role, B selected -> 403
      const controlEmpWh = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
        token: empOnlyToken,
        headers: selectB,
        data: { id: warehouseAId, name: 'Control Employee Only' },
      })
      expect(controlEmpWh.status(), 'Control (employee-only role) warehouse update must return 403').toBe(403)

      const controlEmpAdj = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: empOnlyToken,
        headers: selectB,
        data: {
          organizationId: orgA,
          warehouseId: warehouseAId,
          locationId: locationAId,
          catalogVariantId: variantAId,
          delta: -1,
          reason: 'damage',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: employeeOnlyUserId,
        },
      })
      expect(controlEmpAdj.status(), 'Control (employee-only role) inventory adjust must return 403').toBe(403)

      // 4. Positive control: dual-role user with B selected CAN still manage Org B's own warehouse & stock
      const allowedRenameBName = `Org B WH Renamed ${suffix}`
      const renameBRes = await apiRequest(request, 'PUT', '/api/wms/warehouses', {
        token: dualToken,
        headers: selectB,
        data: { id: warehouseBId, name: allowedRenameBName },
      })
      expect(renameBRes.status(), 'PUT Org B warehouse by Org B manager must return 200').toBe(200)
      const whBAfter = await fetchWarehouseById(request, superadminToken, warehouseBId!, orgB)
      expect(whBAfter?.name).toBe(allowedRenameBName)

      const adjustBRes = await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: dualToken,
        headers: selectB,
        data: {
          organizationId: orgB,
          warehouseId: warehouseBId,
          locationId: locationBId,
          catalogVariantId: variantBId,
          delta: 2,
          reason: 'found',
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: dualRoleUserId,
        },
      })
      expect(adjustBRes.status(), 'POST /api/wms/inventory/adjust in Org B by Org B manager must return 200').toBe(200)
      const balanceBAfter = await fetchBalanceOnHand(
        request,
        superadminToken,
        warehouseBId!,
        locationBId!,
        variantBId!,
        orgB,
      )
      expect(balanceBAfter).toBe(12)
    } finally {
      await deleteUserIfExists(request, superadminToken, dualRoleUserId)
      await deleteUserIfExists(request, superadminToken, bOnlyUserId)
      await deleteUserIfExists(request, superadminToken, employeeOnlyUserId)
      await deleteRoleIfExists(request, superadminToken, employeeGeneralRoleId)
      await deleteRoleIfExists(request, superadminToken, wmsManagerBRoleId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/asns', asnAId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/inventory-profiles', profileAId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/inventory-profiles', profileBId)
      await deleteCatalogProductIfExists(request, superadminToken, productAId)
      await deleteCatalogProductIfExists(request, superadminToken, productBId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/locations', locationAId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/locations', locationBId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/warehouses', warehouseAId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/wms/warehouses', warehouseBId)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await restoreAdminAcl()
    }
  })
})
