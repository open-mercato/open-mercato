import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'catalog', 'wms'],
}

const ALL_ORGS = '__all__'

type IsolatedJsonResult<T = Record<string, unknown>> = {
  status: number
  headers: Record<string, string>
  body: T | null
}

async function isolatedApiCall<T = Record<string, unknown>>(
  fn: (isolated: APIRequestContext) => Promise<APIResponse>,
): Promise<IsolatedJsonResult<T>> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await fn(isolated)
    const body = await readJsonSafe<T>(response)
    return {
      status: response.status(),
      headers: response.headers(),
      body,
    }
  })
}

async function createOrgInventoryFixtures(
  token: string,
  tenantId: string,
  organizationId: string,
  tag: string,
): Promise<{
  warehouseId: string
  warehouseCode: string
  locationId: string
  locationCode: string
  productId: string
  variantId: string
  sku: string
}> {
  const warehouseCode = `WH-${tag}`
  const whRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/warehouses', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        name: `WMS Scope WH ${tag}`,
        code: warehouseCode,
        isActive: true,
        timezone: 'UTC',
      },
    }),
  )
  expect(whRes.status, `POST /api/wms/warehouses in ${organizationId}`).toBe(201)
  const warehouseId = expectId(whRes.body?.id, 'Warehouse create should return id')

  const locationCode = `BIN-${tag}`
  const locRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/locations', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        warehouseId,
        code: locationCode,
        type: 'bin',
        capacityUnits: 1000,
        isActive: true,
      },
    }),
  )
  expect(locRes.status, `POST /api/wms/locations in ${organizationId}`).toBe(201)
  const locationId = expectId(locRes.body?.id, 'Location create should return id')

  const sku = `SKU-${tag}`
  const prodRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/catalog/products', {
      token,
      selectedOrgId: organizationId,
      data: {
        title: `WMS Scope Product ${tag}`,
        sku: `P-${tag}`,
        organizationId,
      },
    }),
  )
  expect(prodRes.status, `POST /api/catalog/products in ${organizationId}`).toBe(201)
  const productId = expectId(prodRes.body?.id, 'Product create should return id')

  const varRes = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/catalog/variants', {
      token,
      selectedOrgId: organizationId,
      data: {
        productId,
        name: `WMS Scope Variant ${tag}`,
        sku,
        isDefault: true,
        organizationId,
      },
    }),
  )
  expect(varRes.status, `POST /api/catalog/variants in ${organizationId}`).toBe(201)
  const variantId = expectId(varRes.body?.id, 'Variant create should return id')

  return { warehouseId, warehouseCode, locationId, locationCode, productId, variantId, sku }
}

async function fetchBalanceOnHand(
  token: string,
  organizationId: string,
  warehouseId: string,
  locationId: string,
  catalogVariantId: string,
): Promise<number> {
  const res = await isolatedApiCall<{ items?: Array<{ quantity_on_hand?: string | number }> }>((isolated) =>
    apiRequestWithSelectedOrg(
      isolated,
      'GET',
      `/api/wms/inventory/balances?warehouseId=${encodeURIComponent(warehouseId)}&locationId=${encodeURIComponent(locationId)}&catalogVariantId=${encodeURIComponent(catalogVariantId)}&page=1&pageSize=10`,
      {
        token,
        selectedOrgId: organizationId,
      },
    ),
  )
  expect(res.status, `GET /api/wms/inventory/balances in ${organizationId}`).toBe(200)
  return Number(res.body?.items?.[0]?.quantity_on_hand ?? 0)
}

test.describe('TC-WMS-INVENTORY-AUTHORIZED-ORG-SCOPE: WMS inventory custom POST and import routes enforce authorized org scope', () => {
  test('blocks cross-org/home-org fallback, fails closed on rejected/empty/__all__ scopes, and preserves authorized Org B operations', async ({ request }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, userId: superadminUserId } = getTokenScope(superadminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `WmsInv!${randomBytes(6).toString('hex')}`

    let orgA: string | null = null
    let orgB: string | null = null
    let orgC: string | null = null
    let scopedRoleId: string | null = null
    let emptyRoleId: string | null = null
    let scopedUserId: string | null = null
    let emptyUserId: string | null = null
    let fixtureA: Awaited<ReturnType<typeof createOrgInventoryFixtures>> | null = null
    let fixtureB: Awaited<ReturnType<typeof createOrgInventoryFixtures>> | null = null

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-INV Org A ${stamp}`,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-INV Org B ${stamp}`,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-INV Org C ${stamp}`,
      })

      fixtureA = await createOrgInventoryFixtures(superadminToken, tenantId, orgA, `A-${stamp}`)
      fixtureB = await createOrgInventoryFixtures(superadminToken, tenantId, orgB, `B-${stamp}`)

      // Seed initial stock (10 units) in Org A so cross-org write attempts can be verified harmless.
      const seedA = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/receive', {
          token: superadminToken,
          selectedOrgId: orgA!,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureA!.warehouseId,
            locationId: fixtureA!.locationId,
            catalogVariantId: fixtureA!.variantId,
            quantity: 10,
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: superadminUserId,
          },
        }),
      )
      expect(seedA.status, 'Seed receive in Org A should return 200').toBe(200)

      // Role scoped strictly to Org B.
      const scopedRoleName = `qa_wms_inv_org_b_${stamp}`
      scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: scopedRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: [
          'wms.view',
          'wms.receive_inventory',
          'wms.adjust_inventory',
          'wms.import',
          'catalog.products.view',
          'catalog.variants.view',
        ],
        organizations: [orgB],
      })

      // Role with explicitly empty organizations list (deny-all).
      const emptyRoleName = `qa_wms_inv_empty_${stamp}`
      emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: emptyRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: ['wms.view', 'wms.receive_inventory', 'wms.adjust_inventory', 'wms.import'],
        organizations: [],
      })

      // Scoped user has home org = orgA, authorized org = [orgB].
      const scopedEmail = `qa-wms-inv-scoped-${stamp}@example.com`
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [scopedRoleName],
        name: `WMS Inv Scoped ${stamp}`,
      })

      const emptyEmail = `qa-wms-inv-empty-${stamp}@example.com`
      emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRoleName],
        name: `WMS Inv Empty ${stamp}`,
      })

      const scopedToken = await getAuthToken(request, scopedEmail, password)
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      // 1. Unauthenticated requests return 401.
      for (const [method, path, data] of [
        ['POST', '/api/wms/inventory/adjust', {}],
        ['POST', '/api/wms/inventory/receive', {}],
        ['POST', '/api/wms/inventory/import/validate', {}],
        ['POST', '/api/wms/inventory/import/apply', {}],
        ['GET', `/api/wms/inventory/import/apply?progressJobId=${randomUUID()}`, undefined],
      ] as const) {
        const res = await isolatedApiCall((isolated) =>
          method === 'GET'
            ? isolated.get(path)
            : isolated.post(path, { data }),
        )
        expect(res.status, `Unauthenticated ${method} ${path} must return 401`).toBe(401)
      }

      // 2. Cross-org body organizationId and foreign tenantId are rejected with 403 while Org B is selected.
      const crossOrgAdjust = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureA!.warehouseId,
            locationId: fixtureA!.locationId,
            catalogVariantId: fixtureA!.variantId,
            delta: -5,
            reason: 'Cross-org attempt',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scopedUserId,
          },
        }),
      )
      expect(crossOrgAdjust.status, 'POST /api/wms/inventory/adjust targeting home orgA must return 403').toBe(403)

      const foreignTenantAdjust = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId: randomUUID(),
            organizationId: orgB,
            warehouseId: fixtureB!.warehouseId,
            locationId: fixtureB!.locationId,
            catalogVariantId: fixtureB!.variantId,
            delta: 1,
            reason: 'Foreign tenant attempt',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scopedUserId,
          },
        }),
      )
      expect(foreignTenantAdjust.status, 'POST /api/wms/inventory/adjust with foreign tenantId must return 403').toBe(403)

      const crossOrgImportValidate = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/validate', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            rows: [{ warehouseCode: fixtureA!.warehouseCode, locationCode: fixtureA!.locationCode, sku: fixtureA!.sku, quantity: '5' }],
          },
        }),
      )
      expect(crossOrgImportValidate.status, 'POST import/validate targeting orgA must return 403').toBe(403)

      const crossOrgImportApply = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgA,
            importBatchId: randomUUID(),
            continueOnError: true,
            rows: [
              {
                rowNumber: 1,
                warehouseId: fixtureA!.warehouseId,
                locationId: fixtureA!.locationId,
                catalogVariantId: fixtureA!.variantId,
                quantity: 5,
                delta: 5,
              },
            ],
          },
        }),
      )
      expect(crossOrgImportApply.status, 'POST import/apply targeting orgA must return 403').toBe(403)

      const foreignTenantImportApply = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId: randomUUID(),
            organizationId: orgB,
            importBatchId: randomUUID(),
            continueOnError: true,
            rows: [
              {
                rowNumber: 1,
                warehouseId: fixtureB!.warehouseId,
                locationId: fixtureB!.locationId,
                catalogVariantId: fixtureB!.variantId,
                quantity: 5,
                delta: 5,
              },
            ],
          },
        }),
      )
      expect(foreignTenantImportApply.status, 'POST import/apply with foreign tenantId must return 403').toBe(403)

      // 3. Stale/unavailable selection returns 422 organization_selection_invalid.
      // GET clears stale om_selected_org cookie; writes do NOT clear it.
      for (const rejectedOrgId of [orgA, orgC, randomUUID()]) {
        const rejectedGet = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'GET', `/api/wms/inventory/import/apply?progressJobId=${randomUUID()}`, {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
          }),
        )
        expect(rejectedGet.status, `GET import/apply with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedGet.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedGet.headers['set-cookie'] ?? '').toContain('om_selected_org=;')

        const rejectedAdjust = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: {
              tenantId,
              organizationId: orgB,
              warehouseId: fixtureB!.warehouseId,
              locationId: fixtureB!.locationId,
              catalogVariantId: fixtureB!.variantId,
              delta: 1,
              reason: 'Rejected selection',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scopedUserId,
            },
          }),
        )
        expect(rejectedAdjust.status, `POST adjust with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedAdjust.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedAdjust.headers['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const rejectedValidate = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/validate', {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: {
              tenantId,
              organizationId: orgB,
              rows: [{ warehouseCode: fixtureB!.warehouseCode, locationCode: fixtureB!.locationCode, sku: fixtureB!.sku, quantity: '1' }],
            },
          }),
        )
        expect(rejectedValidate.status, `POST import/validate with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedValidate.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedValidate.headers['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const rejectedApply = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: {
              tenantId,
              organizationId: orgB,
              importBatchId: randomUUID(),
              continueOnError: true,
              rows: [
                {
                  rowNumber: 1,
                  warehouseId: fixtureB!.warehouseId,
                  locationId: fixtureB!.locationId,
                  catalogVariantId: fixtureB!.variantId,
                  quantity: 1,
                  delta: 1,
                },
              ],
            },
          }),
        )
        expect(rejectedApply.status, `POST import/apply with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedApply.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedApply.headers['set-cookie'] ?? '').not.toContain('om_selected_org=;')
      }

      // 4. Explicitly empty organization scope returns 403 across all inventory endpoints.
      const emptyAdjust = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgA,
            warehouseId: fixtureA!.warehouseId,
            locationId: fixtureA!.locationId,
            catalogVariantId: fixtureA!.variantId,
            delta: 1,
            reason: 'Empty scope',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: emptyUserId,
          },
        }),
      )
      expect(emptyAdjust.status, 'POST adjust with empty org scope must return 403').toBe(403)

      const emptyValidate = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/validate', {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgA,
            rows: [{ warehouseCode: fixtureA!.warehouseCode, locationCode: fixtureA!.locationCode, sku: fixtureA!.sku, quantity: '1' }],
          },
        }),
      )
      expect(emptyValidate.status, 'POST import/validate with empty org scope must return 403').toBe(403)

      const emptyApply = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: {
            tenantId,
            organizationId: orgA,
            importBatchId: randomUUID(),
            continueOnError: true,
            rows: [
              {
                rowNumber: 1,
                warehouseId: fixtureA!.warehouseId,
                locationId: fixtureA!.locationId,
                catalogVariantId: fixtureA!.variantId,
                quantity: 1,
                delta: 1,
              },
            ],
          },
        }),
      )
      expect(emptyApply.status, 'POST import/apply with empty org scope must return 403').toBe(403)

      const emptyGet = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/wms/inventory/import/apply?progressJobId=${randomUUID()}`, {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(emptyGet.status, 'GET import/apply with empty org scope must return 403').toBe(403)

      // 5. Explicit om_selected_org=__all__ returns 400 organization_scope_required (zero fallback to auth.orgId).
      for (const actorToken of [scopedToken, superadminToken]) {
        const allAdjust = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: {
              tenantId,
              warehouseId: fixtureB!.warehouseId,
              locationId: fixtureB!.locationId,
              catalogVariantId: fixtureB!.variantId,
              delta: 1,
              reason: 'All orgs check',
              referenceType: 'manual',
              referenceId: randomUUID(),
              performedBy: scopedUserId,
            },
          }),
        )
        expect(allAdjust.status, 'POST adjust under __all__ must return 400').toBe(400)
        expect(allAdjust.body).toMatchObject({ code: 'organization_scope_required' })

        const allValidate = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/validate', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: {
              tenantId,
              organizationId: orgB,
              rows: [{ warehouseCode: fixtureB!.warehouseCode, locationCode: fixtureB!.locationCode, sku: fixtureB!.sku, quantity: '1' }],
            },
          }),
        )
        expect(allValidate.status, 'POST import/validate under __all__ must return 400').toBe(400)
        expect(allValidate.body).toMatchObject({ code: 'organization_scope_required' })

        const allApply = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: {
              tenantId,
              organizationId: orgB,
              importBatchId: randomUUID(),
              continueOnError: true,
              rows: [
                {
                  rowNumber: 1,
                  warehouseId: fixtureB!.warehouseId,
                  locationId: fixtureB!.locationId,
                  catalogVariantId: fixtureB!.variantId,
                  quantity: 1,
                  delta: 1,
                },
              ],
            },
          }),
        )
        expect(allApply.status, 'POST import/apply under __all__ must return 400').toBe(400)
        expect(allApply.body).toMatchObject({ code: 'organization_scope_required' })

        const allGet = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'GET', `/api/wms/inventory/import/apply?progressJobId=${randomUUID()}`, {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
          }),
        )
        expect(allGet.status, 'GET import/apply under __all__ must return 400').toBe(400)
        expect(allGet.body).toMatchObject({ code: 'organization_scope_required' })
      }

      // 6. Positive controls: authorized Org B operations succeed for scoped user (home=Org A, authorized=[Org B]).
      const receiveB = await isolatedApiCall<{ ok?: boolean; movementId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/receive', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            // Omit organizationId to confirm session-selected Org B is used (not home Org A).
            tenantId,
            warehouseId: fixtureB!.warehouseId,
            locationId: fixtureB!.locationId,
            catalogVariantId: fixtureB!.variantId,
            quantity: 7,
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scopedUserId,
          },
        }),
      )
      expect(receiveB.status, 'POST /api/wms/inventory/receive in authorized Org B must return 200').toBe(200)
      expect(receiveB.body?.ok).toBe(true)

      const validateB = await isolatedApiCall<{
        ok?: boolean
        importBatchId?: string
        rows?: Array<{
          resolved?: {
            warehouseId?: string
            locationId?: string
            catalogVariantId?: string
            quantity?: number
            delta?: number
          }
        }>
      }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/validate', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgB,
            rows: [
              {
                warehouseCode: fixtureB!.warehouseCode,
                locationCode: fixtureB!.locationCode,
                sku: fixtureB!.sku,
                quantity: '3',
              },
            ],
          },
        }),
      )
      expect(validateB.status, 'POST import/validate in authorized Org B must return 200').toBe(200)
      expect(validateB.body?.ok).toBe(true)
      const resolvedRow = validateB.body?.rows?.[0]?.resolved
      expect(resolvedRow?.delta).toBe(3)

      const applyB = await isolatedApiCall<{ ok?: boolean; summary?: { applied?: number } }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/import/apply', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {
            tenantId,
            organizationId: orgB,
            importBatchId: validateB.body?.importBatchId ?? randomUUID(),
            continueOnError: true,
            rows: [
              {
                rowNumber: 1,
                warehouseId: resolvedRow?.warehouseId ?? fixtureB!.warehouseId,
                locationId: resolvedRow?.locationId ?? fixtureB!.locationId,
                catalogVariantId: resolvedRow?.catalogVariantId ?? fixtureB!.variantId,
                quantity: resolvedRow?.quantity ?? 3,
                delta: resolvedRow?.delta ?? 3,
              },
            ],
          },
        }),
      )
      expect(applyB.status, 'POST import/apply in authorized Org B must return 200').toBe(200)
      expect(applyB.body?.summary?.applied).toBe(1)

      const getJobB = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `/api/wms/inventory/import/apply?progressJobId=${randomUUID()}`, {
          token: scopedToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(getJobB.status, 'GET import/apply for unknown job in authorized Org B must pass scope checks and return 404').toBe(404)

      // 7. Verify Org A stock remained completely untouched (10) and Org B stock equals 7 + 3 = 10.
      const balanceA = await fetchBalanceOnHand(
        superadminToken,
        orgA,
        fixtureA.warehouseId,
        fixtureA.locationId,
        fixtureA.variantId,
      )
      expect(balanceA, 'Org A stock must remain untouched at 10').toBe(10)

      const balanceB = await fetchBalanceOnHand(
        superadminToken,
        orgB,
        fixtureB.warehouseId,
        fixtureB.locationId,
        fixtureB.variantId,
      )
      expect(balanceB, 'Org B stock must reflect authorized receive (7) + import apply (3)').toBe(10)
    } finally {
      await deleteUserIfExists(request, superadminToken, scopedUserId)
      await deleteUserIfExists(request, superadminToken, emptyUserId)
      await deleteRoleIfExists(request, superadminToken, scopedRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyRoleId)

      for (const [orgId, fixture] of [
        [orgA, fixtureA],
        [orgB, fixtureB],
      ] as const) {
        if (!orgId || !fixture) continue
        try {
          const onHand = await fetchBalanceOnHand(
            superadminToken,
            orgId,
            fixture.warehouseId,
            fixture.locationId,
            fixture.variantId,
          )
          if (onHand > 0) {
            await isolatedApiCall((isolated) =>
              apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/inventory/adjust', {
                token: superadminToken,
                selectedOrgId: orgId,
                data: {
                  tenantId,
                  organizationId: orgId,
                  warehouseId: fixture.warehouseId,
                  locationId: fixture.locationId,
                  catalogVariantId: fixture.variantId,
                  delta: -onHand,
                  reason: 'Cleanup integration test stock',
                  referenceType: 'manual',
                  referenceId: randomUUID(),
                  performedBy: superadminUserId,
                },
              }),
            )
          }
        } catch {
          // Best-effort stock cleanup before entity deletion
        }
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/locations?id=${encodeURIComponent(fixture.locationId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => undefined)
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/warehouses?id=${encodeURIComponent(fixture.warehouseId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => undefined)
        await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(fixture.productId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }),
        ).catch(() => undefined)
      }

      await deleteOrganizationIfExists(request, superadminToken, orgC)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })
})
