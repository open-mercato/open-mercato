import { randomInt } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-CAT-13725: catalog product tagIds/categoryIds/channelIds SQL EXISTS joins (#13725).
 *
 * Verifies against a real database that pushing tagIds, categoryIds, and channelIds
 * down to QueryEngine SQL EXISTS joins preserves:
 * - tagIds filtering;
 * - direct categoryIds filtering (without descendant expansion on admin products);
 * - channelIds filtering while excluding soft-deleted offers even when withDeleted=true;
 * - combined tagIds + categoryIds + channelIds + id filtering (matching and non-matching id);
 * - All organizations (__all__) and single-organization scoping for channelIds/tagIds/categoryIds.
 */
const ALL_ORGANIZATIONS = '__all__'

type ListResponse = { items?: Array<{ id?: string }>; total?: number }

async function listIds(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  path: string,
): Promise<string[]> {
  const response = await apiRequestWithSelectedOrg(request, 'GET', path, { token, selectedOrgId })
  expect(response.status(), `GET ${path} should return 200`).toBe(200)
  const body = (await readJsonSafe<ListResponse>(response)) ?? {}
  const ids = (body.items ?? [])
    .map((item) => item.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  expect(body.total, `GET ${path} total should match the returned page`).toBe(ids.length)
  return ids.sort()
}

async function createInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', path, {
    token,
    selectedOrgId: organizationId,
    data,
  })
  expect(response.status(), `POST ${path} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `POST ${path} should return an id`)
}

async function deleteInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string | null,
  path: string,
  id: string | null,
): Promise<void> {
  if (!organizationId || !id) return
  await apiRequestWithSelectedOrg(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, {
    token,
    selectedOrgId: organizationId,
  }).catch(() => undefined)
}

test.describe('TC-CAT-13725: product list SQL EXISTS join filters (#13725)', () => {
  test('filters by tagIds, categoryIds, channelIds (excluding soft-deleted offers), combined + id, and All organizations', async ({
    request,
  }) => {
    test.setTimeout(120_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = `${Date.now()}${randomInt(1_000_000)}`
    const tagLabel = `qa13725tag${stamp}`
    const description =
      'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.'

    let orgA: string | null = null
    let orgB: string | null = null
    let channelA: string | null = null
    let channelB: string | null = null
    let parentCatA: string | null = null
    let childCatA: string | null = null
    let catB: string | null = null
    let productMatchA: string | null = null
    let productDeletedOfferA: string | null = null
    let productChildOnlyA: string | null = null
    let productOrgB: string | null = null
    let offerActiveA: string | null = null
    let offerDeletedA: string | null = null
    let offerActiveB: string | null = null

    try {
      orgA = await createOrganizationFixture(request, superadminToken, { name: `QA 13725 A ${stamp}`, tenantId })
      orgB = await createOrganizationFixture(request, superadminToken, { name: `QA 13725 B ${stamp}`, tenantId })

      channelA = await createInOrg(request, superadminToken, orgA, '/api/sales/channels', {
        name: `QA 13725 Channel A ${stamp}`,
        code: `qa-13725-ch-a-${stamp}`,
      })
      channelB = await createInOrg(request, superadminToken, orgB, '/api/sales/channels', {
        name: `QA 13725 Channel B ${stamp}`,
        code: `qa-13725-ch-b-${stamp}`,
      })

      parentCatA = await createInOrg(request, superadminToken, orgA, '/api/catalog/categories', {
        name: `QA 13725 Parent A ${stamp}`,
      })
      childCatA = await createInOrg(request, superadminToken, orgA, '/api/catalog/categories', {
        name: `QA 13725 Child A ${stamp}`,
        parentId: parentCatA,
      })
      catB = await createInOrg(request, superadminToken, orgB, '/api/catalog/categories', {
        name: `QA 13725 Cat B ${stamp}`,
      })

      productMatchA = await createInOrg(request, superadminToken, orgA, '/api/catalog/products', {
        title: `QA 13725 Match A ${stamp}`,
        sku: `QA-13725-MA-${stamp}`,
        description,
        categoryIds: [parentCatA],
        tags: [tagLabel],
      })
      productDeletedOfferA = await createInOrg(request, superadminToken, orgA, '/api/catalog/products', {
        title: `QA 13725 Deleted Offer A ${stamp}`,
        sku: `QA-13725-DA-${stamp}`,
        description,
        categoryIds: [parentCatA],
        tags: [tagLabel],
      })
      productChildOnlyA = await createInOrg(request, superadminToken, orgA, '/api/catalog/products', {
        title: `QA 13725 Child A ${stamp}`,
        sku: `QA-13725-CA-${stamp}`,
        description,
        categoryIds: [childCatA],
      })
      productOrgB = await createInOrg(request, superadminToken, orgB, '/api/catalog/products', {
        title: `QA 13725 Org B ${stamp}`,
        sku: `QA-13725-OB-${stamp}`,
        description,
        categoryIds: [catB],
        tags: [tagLabel],
      })

      offerActiveA = await createInOrg(request, superadminToken, orgA, '/api/catalog/offers', {
        title: `QA 13725 Active Offer A ${stamp}`,
        productId: productMatchA,
        channelId: channelA,
      })
      offerDeletedA = await createInOrg(request, superadminToken, orgA, '/api/catalog/offers', {
        title: `QA 13725 Soft-Deleted Offer A ${stamp}`,
        productId: productDeletedOfferA,
        channelId: channelA,
      })
      const deleteOfferResp = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/catalog/offers?id=${encodeURIComponent(offerDeletedA)}`,
        { token: superadminToken, selectedOrgId: orgA },
      )
      expect(deleteOfferResp.status(), 'soft-deleting offer should return 200').toBe(200)
      offerDeletedA = null

      offerActiveB = await createInOrg(request, superadminToken, orgB, '/api/catalog/offers', {
        title: `QA 13725 Active Offer B ${stamp}`,
        productId: productOrgB,
        channelId: channelB,
      })

      const tagIdsA = await listIds(
        request,
        superadminToken,
        orgA,
        `/api/catalog/tags?search=${encodeURIComponent(tagLabel)}&pageSize=100`,
      )
      expect(tagIdsA).toHaveLength(1)
      const [tagIdA] = tagIdsA

      const allTagIds = await listIds(
        request,
        superadminToken,
        ALL_ORGANIZATIONS,
        `/api/catalog/tags?search=${encodeURIComponent(tagLabel)}&pageSize=100`,
      )
      expect(allTagIds).toHaveLength(2)

      // Direct categoryIds on admin route matches direct assignments only (no descendant expansion)
      expect(
        await listIds(request, superadminToken, orgA, `/api/catalog/products?categoryIds=${parentCatA}&pageSize=100`),
      ).toEqual([productMatchA, productDeletedOfferA].sort())
      expect(
        await listIds(request, superadminToken, orgA, `/api/catalog/products?categoryIds=${childCatA}&pageSize=100`),
      ).toEqual([productChildOnlyA])

      // tagIds
      expect(
        await listIds(request, superadminToken, orgA, `/api/catalog/products?tagIds=${tagIdA}&pageSize=100`),
      ).toEqual([productMatchA, productDeletedOfferA].sort())

      // channelIds excludes soft-deleted offers, even when withDeleted=true is set on products
      expect(
        await listIds(request, superadminToken, orgA, `/api/catalog/products?channelIds=${channelA}&pageSize=100`),
      ).toEqual([productMatchA])
      expect(
        await listIds(
          request,
          superadminToken,
          orgA,
          `/api/catalog/products?channelIds=${channelA}&withDeleted=true&pageSize=100`,
        ),
      ).toEqual([productMatchA])

      // Combined tagIds + categoryIds + channelIds + explicit id (matching vs excluded)
      const combinedBase = `tagIds=${tagIdA}&categoryIds=${parentCatA}&channelIds=${channelA}&pageSize=100`
      expect(
        await listIds(request, superadminToken, orgA, `/api/catalog/products?${combinedBase}&id=${productMatchA}`),
      ).toEqual([productMatchA])
      expect(
        await listIds(
          request,
          superadminToken,
          orgA,
          `/api/catalog/products?${combinedBase}&id=${productDeletedOfferA}`,
        ),
      ).toEqual([])

      // All organizations (__all__) honors channelIds, tagIds, categoryIds across both organizations
      expect(
        await listIds(
          request,
          superadminToken,
          ALL_ORGANIZATIONS,
          `/api/catalog/products?channelIds=${channelA},${channelB}&pageSize=100`,
        ),
      ).toEqual([productMatchA, productOrgB].sort())
      expect(
        await listIds(
          request,
          superadminToken,
          ALL_ORGANIZATIONS,
          `/api/catalog/products?tagIds=${allTagIds.join(',')}&channelIds=${channelA},${channelB}&pageSize=100`,
        ),
      ).toEqual([productMatchA, productOrgB].sort())
    } finally {
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/offers', offerActiveA)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/offers', offerDeletedA)
      await deleteInOrg(request, superadminToken, orgB, '/api/catalog/offers', offerActiveB)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/products', productMatchA)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/products', productDeletedOfferA)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/products', productChildOnlyA)
      await deleteInOrg(request, superadminToken, orgB, '/api/catalog/products', productOrgB)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/categories', childCatA)
      await deleteInOrg(request, superadminToken, orgA, '/api/catalog/categories', parentCatA)
      await deleteInOrg(request, superadminToken, orgB, '/api/catalog/categories', catB)
      await deleteInOrg(request, superadminToken, orgA, '/api/sales/channels', channelA)
      await deleteInOrg(request, superadminToken, orgB, '/api/sales/channels', channelB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
    }
  })
})
