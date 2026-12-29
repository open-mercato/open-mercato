import { randomUUID } from 'node:crypto'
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
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['attachments', 'catalog', 'directory'] }

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const ALL_ORGANIZATIONS = '__all__'
const PRODUCT_ENTITY_ID = 'catalog:catalog_product'
const FIXTURE_PASSWORD = 'QaTest!14717Password'

// Valid 4x4 RGBA PNG image bytes so Sharp decodes and renders resized renditions cleanly.
const VALID_TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8DwHxkzkC4AADxAH+HdRw9wAAAAAElFTkSuQmCC',
  'base64',
)

function resolveUrl(path: string): string {
  return path.startsWith('http://') || path.startsWith('https://') ? path : `${BASE_URL}${path}`
}

async function getWithOrgCookie(
  request: APIRequestContext,
  token: string | null,
  path: string,
  selectedOrgId?: string,
) {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (selectedOrgId) headers.Cookie = `om_selected_org=${selectedOrgId}`
  return request.fetch(resolveUrl(path), { method: 'GET', headers })
}

async function uploadImageInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  params: { entityId: string; recordId: string; fileName: string; partitionCode?: string },
): Promise<string> {
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {
    entityId: params.entityId,
    recordId: params.recordId,
    file: { name: params.fileName, mimeType: 'image/png', buffer: VALID_TEST_PNG },
  }
  if (params.partitionCode) multipart.partitionCode = params.partitionCode
  const response = await request.fetch(resolveUrl('/api/attachments'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Cookie: `om_selected_org=${selectedOrgId}`,
    },
    multipart,
  })
  expect(
    response.status(),
    `POST /api/attachments (${params.fileName}) should return 200 (got ${response.status()}: ${await response.text()})`,
  ).toBe(200)
  const body = await readJsonSafe<{ item?: { id?: string }; id?: string }>(response)
  return expectId(body?.item?.id ?? body?.id, 'POST /api/attachments should return an attachment id')
}

async function createProductInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  title: string,
  sku: string,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
    token,
    selectedOrgId,
    data: { title, sku, description: 'Fixture product for TC-ATT-14717' },
  })
  expect(
    response.status(),
    `POST /api/catalog/products should return 201 (got ${response.status()}: ${await response.text()})`,
  ).toBe(201)
  const body = await readJsonSafe<{ id?: string; productId?: string }>(response)
  return expectId(body?.id ?? body?.productId, 'POST /api/catalog/products should return a product id')
}

/**
 * TC-ATT-14717 [P0]: cross-organization product images and attachments remain visible
 * when "All organizations" is selected by a non-superadmin tenant admin (#14717).
 *
 * Covers live Next.js + PostgreSQL + DI + RBAC across:
 * - GET /api/attachments?entityId=catalog:catalog_product&recordId=<productId>
 * - GET /api/attachments/image/<id>/<fileName>?width=360&height=360
 * - GET /api/attachments/image/<id>/<fileName>
 * - GET /api/attachments/file/<id>
 */
test.describe('TC-ATT-14717: cross-org attachments under All organizations', () => {
  test('non-superadmin tenant admin sees another organization product images under All organizations while scope boundaries stay enforced', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      // Tenant 1 with three sibling organizations: OrgA (home), OrgB (sibling), OrgC (sibling)
      const tenant1Resp = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 14717 Tenant 1 ${stamp}` },
      })
      expect(tenant1Resp.status()).toBe(201)
      const tenant1Id = expectId((await readJsonSafe<{ id?: string }>(tenant1Resp))?.id, 'tenant1 id')
      cleanups.push(() =>
        apiRequest(request, 'DELETE', '/api/directory/tenants', {
          token: superadminToken,
          data: { id: tenant1Id },
        }).catch(() => {}),
      )

      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `QA 14717 Org A ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `QA 14717 Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `QA 14717 Org C ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgC))

      // 1. Non-superadmin tenant admin (`organizations: null`, home = OrgA)
      const tenantAdminRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `qa-14717-admin-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, tenantAdminRoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantAdminRoleId,
        features: ['catalog.*', 'attachments.*', 'directory.organizations.view'],
        organizations: null,
      })
      const adminEmail = `qa-14717-admin-${stamp}@test.invalid`
      const adminUserId = await createUserFixture(request, superadminToken, {
        email: adminEmail,
        password: FIXTURE_PASSWORD,
        organizationId: orgA,
        roles: [tenantAdminRoleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, adminUserId))
      const tenantAdminToken = await getAuthToken(request, adminEmail, FIXTURE_PASSWORD)

      // 2. Scoped multi-org user (`organizations: [OrgA, OrgB]`, home = OrgA; OrgC is foreign)
      const scopedRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `qa-14717-scoped-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, scopedRoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: ['catalog.products.view', 'attachments.view', 'directory.organizations.view'],
        organizations: [orgA, orgB],
      })
      const scopedEmail = `qa-14717-scoped-${stamp}@test.invalid`
      const scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password: FIXTURE_PASSWORD,
        organizationId: orgA,
        roles: [scopedRoleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, scopedUserId))
      const scopedToken = await getAuthToken(request, scopedEmail, FIXTURE_PASSWORD)

      // 3. Narrow user (`attachments.view` only, no `catalog.products.view`, `organizations: null`, home = OrgA)
      const narrowRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: tenant1Id,
        name: `qa-14717-narrow-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, narrowRoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: narrowRoleId,
        features: ['attachments.view', 'directory.organizations.view'],
        organizations: null,
      })
      const narrowEmail = `qa-14717-narrow-${stamp}@test.invalid`
      const narrowUserId = await createUserFixture(request, superadminToken, {
        email: narrowEmail,
        password: FIXTURE_PASSWORD,
        organizationId: orgA,
        roles: [narrowRoleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, narrowUserId))
      const narrowToken = await getAuthToken(request, narrowEmail, FIXTURE_PASSWORD)

      // 4. Cross-tenant actor (Tenant 2, `organizations: null`)
      const tenant2Resp = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 14717 Tenant 2 ${stamp}` },
      })
      expect(tenant2Resp.status()).toBe(201)
      const tenant2Id = expectId((await readJsonSafe<{ id?: string }>(tenant2Resp))?.id, 'tenant2 id')
      cleanups.push(() =>
        apiRequest(request, 'DELETE', '/api/directory/tenants', {
          token: superadminToken,
          data: { id: tenant2Id },
        }).catch(() => {}),
      )
      const tenant2Org = await createOrganizationFixture(request, superadminToken, {
        tenantId: tenant2Id,
        name: `QA 14717 Tenant 2 Org ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, tenant2Org))
      const tenant2RoleId = await createRoleFixture(request, superadminToken, {
        tenantId: tenant2Id,
        name: `qa-14717-t2-admin-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, tenant2RoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenant2RoleId,
        features: ['catalog.*', 'attachments.*', 'directory.organizations.view'],
        organizations: null,
      })
      const tenant2Email = `qa-14717-t2-admin-${stamp}@test.invalid`
      const tenant2UserId = await createUserFixture(request, superadminToken, {
        email: tenant2Email,
        password: FIXTURE_PASSWORD,
        organizationId: tenant2Org,
        roles: [tenant2RoleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, tenant2UserId))
      const tenant2Token = await getAuthToken(request, tenant2Email, FIXTURE_PASSWORD)

      // Create products and upload images in OrgB (2 product images + 1 private attachment) and OrgC (1 product image)
      const productB = await createProductInOrg(request, tenantAdminToken, orgB, `QA 14717 OrgB Product ${stamp}`, `QA-14717-B-${stamp}`)
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productB)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgB,
        }).catch(() => {}),
      )

      const productC = await createProductInOrg(request, tenantAdminToken, orgC, `QA 14717 OrgC Product ${stamp}`, `QA-14717-C-${stamp}`)
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productC)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgC,
        }).catch(() => {}),
      )

      const imgB1 = await uploadImageInOrg(request, tenantAdminToken, orgB, {
        entityId: PRODUCT_ENTITY_ID,
        recordId: productB,
        fileName: 'org-b-photo-1.png',
      })
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(imgB1)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgB,
        }).catch(() => {}),
      )

      const imgB2 = await uploadImageInOrg(request, tenantAdminToken, orgB, {
        entityId: PRODUCT_ENTITY_ID,
        recordId: productB,
        fileName: 'org-b-photo-2.png',
      })
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(imgB2)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgB,
        }).catch(() => {}),
      )

      const privateB = await uploadImageInOrg(request, tenantAdminToken, orgB, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        fileName: 'org-b-private.png',
        partitionCode: 'privateAttachments',
      })
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(privateB)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgB,
        }).catch(() => {}),
      )

      const imgC1 = await uploadImageInOrg(request, tenantAdminToken, orgC, {
        entityId: PRODUCT_ENTITY_ID,
        recordId: productC,
        fileName: 'org-c-photo-1.png',
      })
      cleanups.push(() =>
        apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(imgC1)}`, {
          token: tenantAdminToken,
          selectedOrgId: orgC,
        }).catch(() => {}),
      )

      const listBPath = `/api/attachments?entityId=${encodeURIComponent(PRODUCT_ENTITY_ID)}&recordId=${encodeURIComponent(productB)}`
      const listCPath = `/api/attachments?entityId=${encodeURIComponent(PRODUCT_ENTITY_ID)}&recordId=${encodeURIComponent(productC)}`
      const resizedImgB1Path = `/api/attachments/image/${imgB1}/org-b-photo-1.png?width=360&height=360`
      const rawImgB2Path = `/api/attachments/image/${imgB2}/org-b-photo-2.png`
      const fileB1Path = `/api/attachments/file/${imgB1}`
      const privateFileBPath = `/api/attachments/file/${privateB}`
      const imgC1Path = `/api/attachments/image/${imgC1}/org-c-photo-1.png?width=360&height=360`
      const fileC1Path = `/api/attachments/file/${imgC1}`

      // Scenario 1: Non-superadmin tenant admin under "All organizations" (__all__)
      const listUnderAll = await getWithOrgCookie(request, tenantAdminToken, listBPath, ALL_ORGANIZATIONS)
      expect(listUnderAll.status(), 'GET /api/attachments for OrgB product under __all__ should return 200').toBe(200)
      const listUnderAllBody = await readJsonSafe<{ items?: Array<{ id?: string; fileName?: string; thumbnailUrl?: string }> }>(listUnderAll)
      const listedIds = (listUnderAllBody?.items ?? []).map((item) => item.id)
      expect(listedIds).toEqual(expect.arrayContaining([imgB1, imgB2]))
      expect(listUnderAllBody?.items?.every((item) => typeof item.thumbnailUrl === 'string' && item.thumbnailUrl.includes('/api/attachments/image/'))).toBe(true)

      const resizedUnderAll = await getWithOrgCookie(request, tenantAdminToken, resizedImgB1Path, ALL_ORGANIZATIONS)
      expect(resizedUnderAll.status(), 'resized product image from OrgB under __all__ should return 200').toBe(200)
      expect(resizedUnderAll.headers()['content-type']).toContain('image/png')
      expect((await resizedUnderAll.body()).byteLength).toBeGreaterThan(0)

      const rawUnderAll = await getWithOrgCookie(request, tenantAdminToken, rawImgB2Path, ALL_ORGANIZATIONS)
      expect(rawUnderAll.status(), 'offer thumbnail image from OrgB under __all__ should return 200').toBe(200)
      expect(rawUnderAll.headers()['content-type']).toContain('image/png')
      expect((await rawUnderAll.body()).byteLength).toBeGreaterThan(0)

      const fileUnderAll = await getWithOrgCookie(request, tenantAdminToken, fileB1Path, ALL_ORGANIZATIONS)
      expect(fileUnderAll.status(), 'attachment file from OrgB under __all__ should return 200').toBe(200)
      expect((await fileUnderAll.body()).byteLength).toBeGreaterThan(0)

      const privateFileUnderAll = await getWithOrgCookie(request, tenantAdminToken, privateFileBPath, ALL_ORGANIZATIONS)
      expect(privateFileUnderAll.status(), 'private attachment from OrgB under __all__ should return 200 for authorized tenant admin').toBe(200)
      expect(privateFileUnderAll.headers()['cache-control']).toBe('private, no-store')

      // Scenario 2: Non-superadmin tenant admin with OrgB explicitly selected (parity)
      const listUnderOrgB = await getWithOrgCookie(request, tenantAdminToken, listBPath, orgB)
      expect(listUnderOrgB.status()).toBe(200)
      expect(((await readJsonSafe<{ items?: Array<{ id?: string }> }>(listUnderOrgB))?.items ?? []).map((i) => i.id)).toEqual(
        expect.arrayContaining([imgB1, imgB2]),
      )
      expect((await getWithOrgCookie(request, tenantAdminToken, resizedImgB1Path, orgB)).status()).toBe(200)

      // Scenario 3: Non-superadmin tenant admin with OrgA explicitly selected -> OrgB stays hidden
      const listUnderOrgA = await getWithOrgCookie(request, tenantAdminToken, listBPath, orgA)
      expect(listUnderOrgA.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(listUnderOrgA))?.items).toEqual([])
      expect((await getWithOrgCookie(request, tenantAdminToken, resizedImgB1Path, orgA)).status()).toBe(404)
      expect((await getWithOrgCookie(request, tenantAdminToken, fileB1Path, orgA)).status()).toBe(404)

      // Scenario 4: Scoped user ([OrgA, OrgB], home=OrgA) -> OrgB allowed when selected; OrgC never reachable
      const scopedListB = await getWithOrgCookie(request, scopedToken, listBPath, orgB)
      expect(scopedListB.status()).toBe(200)
      expect(((await readJsonSafe<{ items?: Array<{ id?: string }> }>(scopedListB))?.items ?? []).map((i) => i.id)).toEqual(
        expect.arrayContaining([imgB1, imgB2]),
      )
      expect((await getWithOrgCookie(request, scopedToken, resizedImgB1Path, orgB)).status()).toBe(200)

      for (const foreignCookie of [ALL_ORGANIZATIONS, orgB, orgC]) {
        const scopedListC = await getWithOrgCookie(request, scopedToken, listCPath, foreignCookie)
        expect(scopedListC.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(scopedListC))?.items).toEqual([])
        expect((await getWithOrgCookie(request, scopedToken, imgC1Path, foreignCookie)).status()).toBe(404)
        expect((await getWithOrgCookie(request, scopedToken, fileC1Path, foreignCookie)).status()).toBe(404)
      }

      // Scenario 5: Narrow user (attachments.view only, no catalog.products.view) under __all__ -> 403 on list
      const narrowListB = await getWithOrgCookie(request, narrowToken, listBPath, ALL_ORGANIZATIONS)
      expect(narrowListB.status()).toBe(403)

      // Scenario 6: Cross-tenant actor (Tenant 2) under __all__ -> empty list & 404 on image/file
      const crossTenantList = await getWithOrgCookie(request, tenant2Token, listBPath, ALL_ORGANIZATIONS)
      expect(crossTenantList.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(crossTenantList))?.items).toEqual([])
      expect((await getWithOrgCookie(request, tenant2Token, resizedImgB1Path, ALL_ORGANIZATIONS)).status()).toBe(404)
      expect((await getWithOrgCookie(request, tenant2Token, fileB1Path, ALL_ORGANIZATIONS)).status()).toBe(404)

      // Scenario 7: Superadmin under "All organizations" keeps cross-org read parity
      const superadminListB = await request.fetch(resolveUrl(listBPath), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${superadminToken}`,
          Cookie: `om_selected_tenant=${tenant1Id}; om_selected_org=${ALL_ORGANIZATIONS}`,
        },
      })
      expect(superadminListB.status()).toBe(200)
      expect(((await readJsonSafe<{ items?: Array<{ id?: string }> }>(superadminListB))?.items ?? []).map((i) => i.id)).toEqual(
        expect.arrayContaining([imgB1, imgB2]),
      )
      const superadminImgB1 = await request.fetch(resolveUrl(resizedImgB1Path), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${superadminToken}`,
          Cookie: `om_selected_tenant=${tenant1Id}; om_selected_org=${ALL_ORGANIZATIONS}`,
        },
      })
      expect(superadminImgB1.status()).toBe(200)
      expect(superadminImgB1.headers()['content-type']).toContain('image/png')

      // Scenario 8: Unauthenticated request to tenant-scoped image/file -> 401
      expect((await getWithOrgCookie(request, null, resizedImgB1Path)).status()).toBe(401)
      expect((await getWithOrgCookie(request, null, fileB1Path)).status()).toBe(401)
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
