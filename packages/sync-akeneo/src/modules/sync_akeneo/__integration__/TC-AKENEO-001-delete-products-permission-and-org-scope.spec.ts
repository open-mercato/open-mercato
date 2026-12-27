import { randomInt, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = {
  dependsOnModules: ['sync_akeneo', 'catalog', 'data_sync', 'integrations', 'progress', 'entities'],
}

type CreateResponse = { id?: string }
type ProductListResponse = { items?: Array<Record<string, unknown>> }
type DeleteProductsResponse = {
  ok?: boolean
  progressJobId?: string | null
  message?: string
  requiredFeatures?: string[]
}
type CustomFieldsResponse = { ok?: boolean; productKeys?: string[]; variantKeys?: string[] }
type ProgressJobResponse = {
  id?: string
  status?: string
  organizationId?: string | null
  errorMessage?: string | null
  resultSummary?: { requestedProductCount: number; deletedProductCount: number; skippedProductCount: number }
}

const DELETE_PRODUCTS_QUEUE = 'sync-akeneo-delete-products'
const PROGRESS_POLL_INTERVAL_MS = 300
const PROGRESS_POLL_TIMEOUT_MS = 30_000

async function createProductInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  title: string,
  metadata?: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
    token,
    selectedOrgId: orgId,
    data: metadata ? { title, metadata } : { title },
  })
  expect(response.status(), `creating product "${title}" should return 201`).toBe(201)
  const body = await readJsonSafe<CreateResponse>(response)
  return expectId(body?.id, `product "${title}" creation response should include id`)
}

async function countProductInOrg(
  request: APIRequestContext,
  superadminToken: string,
  orgId: string,
  productId: string,
): Promise<number> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/catalog/products?id=${encodeURIComponent(productId)}`,
    { token: superadminToken, selectedOrgId: orgId },
  )
  expect(response.status(), `reading product ${productId} in org ${orgId} should return 200`).toBe(200)
  const body = await readJsonSafe<ProductListResponse>(response)
  return body?.items?.length ?? 0
}

async function insertAkeneoProductMapping(params: {
  tenantId: string
  organizationId: string
  productId: string
  externalId: string
}): Promise<string> {
  const mappingId = randomUUID()
  await withClient(async (client) => {
    await client.query(
      `insert into sync_external_id_mappings
        (id, integration_id, internal_entity_type, internal_entity_id, external_id, sync_status, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sync_akeneo', 'catalog_product', $2, $3, 'synced', $4, $5, now(), now())`,
      [mappingId, params.productId, params.externalId, params.organizationId, params.tenantId],
    )
  })
  return mappingId
}

async function waitForProgressJob(
  request: APIRequestContext,
  superadminToken: string,
  selectedOrgId: string,
  jobId: string,
): Promise<ProgressJobResponse> {
  await drainIntegrationQueue(DELETE_PRODUCTS_QUEUE)
  const deadline = Date.now() + PROGRESS_POLL_TIMEOUT_MS
  let last: ProgressJobResponse | null = null
  while (Date.now() < deadline) {
    const response = await apiRequestWithSelectedOrg(request, 'GET', `/api/progress/jobs/${jobId}`, {
      token: superadminToken,
      selectedOrgId,
    })
    if (response.ok()) {
      const body = await readJsonSafe<ProgressJobResponse>(response)
      if (body) {
        last = body
        if (body.status === 'completed' || body.status === 'failed' || body.status === 'cancelled') {
          return body
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, PROGRESS_POLL_INTERVAL_MS))
  }
  throw new Error(
    `Progress job ${jobId} did not finish within ${PROGRESS_POLL_TIMEOUT_MS}ms (last: ${JSON.stringify(last)})`,
  )
}

/**
 * TC-AKENEO-001: Permission and organization scope enforcement for sync_akeneo routes (#13900).
 *
 * Verifies:
 * 1. A role holding only `data_sync.configure` (without `catalog.products.manage`) receives 403
 *    on POST /api/sync_akeneo/delete-products (matching the DELETE /api/catalog/products control)
 *    and cannot delete Akeneo-imported products.
 * 2. A role holding both `data_sync.configure` and `catalog.products.manage`, limited to org B
 *    while the user's home organization is org A, runs delete-products and custom-fields/discovery/
 *    first-import in authorized org B — never deleting or reading org A's records.
 * 3. Authorized controls: a multi-org user with both features deletes only the selected
 *    organization's Akeneo-imported products, leaving non-Akeneo products and other orgs intact.
 */
test.describe('TC-AKENEO-001: sync_akeneo delete-products permission & organization scope (#13900)', () => {
  test('denies POST /api/sync_akeneo/delete-products with 403 when catalog.products.manage is missing', async ({ request }) => {
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = `QaAkeneo13900!${randomInt(10_000)}`
    const email = `qa-akeneo-nocat-${stamp}@acme.com`

    let superadminToken: string | null = null
    let tenantId: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let importedProductAId: string | null = null
    let plainProductAId: string | null = null
    const mappingIds: string[] = []

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      tenantId = getTokenScope(superadminToken).tenantId

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 NoCat Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 NoCat Org B ${stamp}`,
        tenantId,
      })

      importedProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Imported A ${stamp}`,
        { source: 'akeneo' },
      )
      mappingIds.push(
        await insertAkeneoProductMapping({
          tenantId,
          organizationId: orgAId,
          productId: importedProductAId,
          externalId: `akeneo-nocat-${stamp}`,
        }),
      )
      plainProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Plain A ${stamp}`,
      )

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_akeneo_nocat_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['data_sync.configure'],
        organizations: [orgBId],
      })

      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      // Control: DELETE /api/catalog/products returns 403 without catalog.products.manage.
      const controlDelete = await apiRequest(
        request,
        'DELETE',
        `/api/catalog/products?id=${encodeURIComponent(importedProductAId)}`,
        { token: userToken },
      )
      expect(controlDelete.status(), 'control DELETE /api/catalog/products must return 403').toBe(403)

      // Target: POST /api/sync_akeneo/delete-products must also return 403 without catalog.products.manage.
      const deleteResponse = await apiRequest(request, 'POST', '/api/sync_akeneo/delete-products', {
        token: userToken,
        data: { confirm: true },
      })
      expect(
        deleteResponse.status(),
        'POST /api/sync_akeneo/delete-products without catalog.products.manage must return 403',
      ).toBe(403)
      const deleteForbiddenBody = await readJsonSafe<DeleteProductsResponse>(deleteResponse)
      expect(
        deleteForbiddenBody?.requiredFeatures,
        '403 response should identify catalog.products.manage as a required feature',
      ).toEqual(expect.arrayContaining(['data_sync.configure', 'catalog.products.manage']))

      expect(
        await countProductInOrg(request, superadminToken, orgAId, importedProductAId),
        'imported product in home org A must survive',
      ).toBe(1)
      expect(
        await countProductInOrg(request, superadminToken, orgAId, plainProductAId),
        'non-Akeneo product in home org A must survive',
      ).toBe(1)
    } finally {
      if (tenantId && mappingIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            'delete from sync_external_id_mappings where id = any($1::uuid[]) and tenant_id = $2',
            [mappingIds, tenantId],
          )
        }).catch(() => undefined)
      }
      for (const [orgId, productId] of [
        [orgAId, importedProductAId],
        [orgAId, plainProductAId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgId },
          ).catch(() => undefined)
        }
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })

  test('scopes delete-products and Akeneo helper routes to the authorized organization, never home org A when role is limited to org B', async ({ request }) => {
    test.slow()
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = `QaAkeneoScope!${randomInt(10_000)}`
    const email = `qa-akeneo-orgb-${stamp}@acme.com`

    let superadminToken: string | null = null
    let tenantId: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let importedProductAId: string | null = null
    let plainProductAId: string | null = null
    let importedProductBId: string | null = null
    let plainProductBId: string | null = null
    const mappingIds: string[] = []
    const customFieldDefIds: string[] = []

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      tenantId = getTokenScope(superadminToken).tenantId

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 Scope Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 Scope Org B ${stamp}`,
        tenantId,
      })

      importedProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Scope Imported A ${stamp}`,
        { source: 'akeneo' },
      )
      plainProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Scope Plain A ${stamp}`,
      )
      importedProductBId = await createProductInOrg(
        request,
        superadminToken,
        orgBId,
        `QA Akeneo Scope Imported B ${stamp}`,
        { source: 'akeneo' },
      )
      plainProductBId = await createProductInOrg(
        request,
        superadminToken,
        orgBId,
        `QA Akeneo Scope Plain B ${stamp}`,
      )

      mappingIds.push(
        await insertAkeneoProductMapping({
          tenantId,
          organizationId: orgAId,
          productId: importedProductAId,
          externalId: `akeneo-scope-a-${stamp}`,
        }),
        await insertAkeneoProductMapping({
          tenantId,
          organizationId: orgBId,
          productId: importedProductBId,
          externalId: `akeneo-scope-b-${stamp}`,
        }),
      )

      const keyOrgA = `akeneo_org_a_${stamp.replace(/[^a-z0-9]/gi, '_')}`
      const keyOrgB = `akeneo_org_b_${stamp.replace(/[^a-z0-9]/gi, '_')}`
      const cfDefAId = randomUUID()
      const cfDefBId = randomUUID()
      customFieldDefIds.push(cfDefAId, cfDefBId)
      await withClient(async (client) => {
        for (const [id, orgId, key] of [
          [cfDefAId, orgAId, keyOrgA],
          [cfDefBId, orgBId, keyOrgB],
        ] as const) {
          await client.query(
            `insert into custom_field_defs
              (id, entity_id, organization_id, tenant_id, key, kind, is_active, created_at, updated_at)
             values ($1, 'catalog:catalog_product', $2, $3, $4, 'text', true, now(), now())`,
            [id, orgId, tenantId, key],
          )
        }
      })

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_akeneo_orgb_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['data_sync.configure', 'catalog.products.manage', 'catalog.products.view'],
        organizations: [orgBId],
      })

      // Home organization is org A, while role access is limited strictly to org B.
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      // 1. GET /api/sync_akeneo/custom-fields with no org cookie resolves authorized org B, never home org A.
      const customFieldsResponse = await apiRequest(request, 'GET', '/api/sync_akeneo/custom-fields', {
        token: userToken,
      })
      expect(customFieldsResponse.status(), 'GET /api/sync_akeneo/custom-fields should return 200').toBe(200)
      const customFieldsBody = await readJsonSafe<CustomFieldsResponse>(customFieldsResponse)
      expect(customFieldsBody?.productKeys).toContain(keyOrgB)
      expect(customFieldsBody?.productKeys).not.toContain(keyOrgA)

      // 2. Explicit selection of home org A (outside role scope) is denied on Akeneo routes.
      const deniedDeleteA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/sync_akeneo/delete-products',
        {
          token: userToken,
          selectedOrgId: orgAId,
          data: { confirm: true },
        },
      )
      expect(
        [403, 409, 422],
        'POST /api/sync_akeneo/delete-products targeting unauthorized home org A must be rejected',
      ).toContain(deniedDeleteA.status())

      // 3. POST /api/sync_akeneo/delete-products with no org cookie must execute in authorized org B,
      //    deleting org B's Akeneo-imported product and leaving org A completely untouched.
      const deleteResponse = await apiRequest(request, 'POST', '/api/sync_akeneo/delete-products', {
        token: userToken,
        data: { confirm: true },
      })
      expect(deleteResponse.status(), 'POST /api/sync_akeneo/delete-products in authorized org B should return 202').toBe(202)
      const deleteBody = await readJsonSafe<DeleteProductsResponse>(deleteResponse)
      const progressJobId = expectId(deleteBody?.progressJobId ?? undefined, 'delete-products should return progressJobId')

      const job = await waitForProgressJob(request, superadminToken, orgBId, progressJobId)
      expect(job.status, `delete-products job in org B should complete (job: ${JSON.stringify(job)})`).toBe('completed')
      expect(job.organizationId, 'delete-products progress job must be scoped to authorized org B').toBe(orgBId)

      expect(
        await countProductInOrg(request, superadminToken, orgAId, importedProductAId),
        'imported product in home org A must NOT be deleted when role is limited to org B',
      ).toBe(1)
      expect(
        await countProductInOrg(request, superadminToken, orgAId, plainProductAId),
        'plain product in home org A must NOT be deleted',
      ).toBe(1)
      expect(
        await countProductInOrg(request, superadminToken, orgBId, importedProductBId),
        'imported product in authorized org B should be deleted',
      ).toBe(0)
      expect(
        await countProductInOrg(request, superadminToken, orgBId, plainProductBId),
        'non-Akeneo product in authorized org B must survive',
      ).toBe(1)

      // 4. Discovery and first-import GET work cleanly in authorized org B.
      const discoveryRes = await apiRequest(request, 'GET', '/api/sync_akeneo/discovery', { token: userToken })
      expect(discoveryRes.status(), 'GET /api/sync_akeneo/discovery should return 200').toBe(200)
      const firstImportRes = await apiRequest(request, 'GET', '/api/sync_akeneo/first-import', { token: userToken })
      expect(firstImportRes.status(), 'GET /api/sync_akeneo/first-import should return 200').toBe(200)
    } finally {
      if (tenantId && customFieldDefIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            'delete from custom_field_defs where id = any($1::uuid[]) and tenant_id = $2',
            [customFieldDefIds, tenantId],
          )
        }).catch(() => undefined)
      }
      if (tenantId && mappingIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            'delete from sync_external_id_mappings where id = any($1::uuid[]) and tenant_id = $2',
            [mappingIds, tenantId],
          )
        }).catch(() => undefined)
      }
      for (const [orgId, productId] of [
        [orgAId, importedProductAId],
        [orgAId, plainProductAId],
        [orgBId, importedProductBId],
        [orgBId, plainProductBId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgId },
          ).catch(() => undefined)
        }
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })

  test('authorized multi-org actor deletes only the selected organization Akeneo products and preserves non-Akeneo products', async ({ request }) => {
    test.slow()
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = `QaAkeneoCtrl!${randomInt(10_000)}`
    const email = `qa-akeneo-ctrl-${stamp}@acme.com`

    let superadminToken: string | null = null
    let tenantId: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let importedProductAId: string | null = null
    let plainProductAId: string | null = null
    let importedProductBId: string | null = null
    const mappingIds: string[] = []

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      tenantId = getTokenScope(superadminToken).tenantId

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 Ctrl Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Akeneo 13900 Ctrl Org B ${stamp}`,
        tenantId,
      })

      importedProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Ctrl Imported A ${stamp}`,
      )
      plainProductAId = await createProductInOrg(
        request,
        superadminToken,
        orgAId,
        `QA Akeneo Ctrl Plain A ${stamp}`,
      )
      importedProductBId = await createProductInOrg(
        request,
        superadminToken,
        orgBId,
        `QA Akeneo Ctrl Imported B ${stamp}`,
        { source: 'akeneo' },
      )

      mappingIds.push(
        await insertAkeneoProductMapping({
          tenantId,
          organizationId: orgAId,
          productId: importedProductAId,
          externalId: `akeneo-ctrl-a-${stamp}`,
        }),
        await insertAkeneoProductMapping({
          tenantId,
          organizationId: orgBId,
          productId: randomUUID(),
          externalId: `akeneo-already-deleted-${stamp}`,
        }),
      )

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_akeneo_ctrl_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['data_sync.configure', 'catalog.products.manage', 'catalog.products.view'],
        organizations: [orgAId, orgBId],
      })

      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, password)

      // With org B selected, only org B's imported product is deleted; org A's imported product survives.
      const deleteOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/sync_akeneo/delete-products',
        {
          token: userToken,
          selectedOrgId: orgBId,
          data: { confirm: true },
        },
      )
      expect(deleteOrgB.status(), 'delete-products with org B selected should return 202').toBe(202)
      const deleteOrgBBody = await readJsonSafe<DeleteProductsResponse>(deleteOrgB)
      const jobBId = expectId(deleteOrgBBody?.progressJobId ?? undefined, 'org B progressJobId')
      const jobB = await waitForProgressJob(request, superadminToken, orgBId, jobBId)
      expect(jobB.status).toBe('completed')
      expect(jobB.organizationId).toBe(orgBId)
      expect(jobB.resultSummary, 'retry skips stale mappings and deletes the live metadata-only product').toMatchObject({
        requestedProductCount: 1, deletedProductCount: 1, skippedProductCount: 0,
      })

      expect(await countProductInOrg(request, superadminToken, orgBId, importedProductBId)).toBe(0)
      expect(await countProductInOrg(request, superadminToken, orgAId, importedProductAId)).toBe(1)
      expect(await countProductInOrg(request, superadminToken, orgAId, plainProductAId)).toBe(1)

      // With home org A selected, org A's imported product is deleted while its non-Akeneo product survives.
      const deleteOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/sync_akeneo/delete-products',
        {
          token: userToken,
          selectedOrgId: orgAId,
          data: { confirm: true },
        },
      )
      expect(deleteOrgA.status(), 'delete-products with org A selected should return 202').toBe(202)
      const deleteOrgABody = await readJsonSafe<DeleteProductsResponse>(deleteOrgA)
      const jobAId = expectId(deleteOrgABody?.progressJobId ?? undefined, 'org A progressJobId')
      const jobA = await waitForProgressJob(request, superadminToken, orgAId, jobAId)
      expect(jobA.status).toBe('completed')
      expect(jobA.organizationId).toBe(orgAId)

      expect(await countProductInOrg(request, superadminToken, orgAId, importedProductAId)).toBe(0)
      expect(await countProductInOrg(request, superadminToken, orgAId, plainProductAId)).toBe(1)
    } finally {
      if (tenantId && mappingIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            'delete from sync_external_id_mappings where id = any($1::uuid[]) and tenant_id = $2',
            [mappingIds, tenantId],
          )
        }).catch(() => undefined)
      }
      for (const [orgId, productId] of [
        [orgAId, importedProductAId],
        [orgAId, plainProductAId],
        [orgBId, importedProductBId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgId },
          ).catch(() => undefined)
        }
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })
})
