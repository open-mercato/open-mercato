import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['catalog', 'sales', 'attachments', 'directory'] }

/**
 * TC-CAT-14718: Saving an existing sales channel offer under "All organizations" (#14718)
 *
 * Verifies:
 * 1. In the browser on `/backend/sales/channels/<channelId>/offers/<offerId>/edit` with
 *    "All organizations" (`om_selected_org=__all__`) selected, a tenant admin can switch
 *    the default media override tile on an offer belonging to a non-home organization and
 *    click "Save changes" without receiving "Organization context is required.".
 *    Reloading / reopening the edit page preserves the newly chosen tile as "Active", and
 *    an untouched home-organization offer stays unchanged.
 * 2. Direct API `PUT /api/catalog/offers` with `om_selected_org=__all__` and no
 *    `organizationId` in the body succeeds for an authorized tenant admin and superadmin,
 *    enforces optimistic locking (409 on stale header), and blocks unauthorized callers:
 *    restricted actors receive 404 without a lock header, identical 409 echoing their own
 *    `expectedUpdatedAt` with a lock header (matching a nonexistent UUID, zero oracle),
 *    403 when passing a foreign `organizationId`, 422 on invalid org selection, and 403
 *    for an empty-organization scope.
 */

const ALL_ORGANIZATIONS = '__all__'
const PRODUCT_ENTITY_ID = 'catalog:catalog_product'
const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const BASE_URL = process.env.BASE_URL?.trim() || null

function resolveUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path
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
  expect(response.status(), `POST ${path} should return 201 (${await response.text()})`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `POST ${path} should return an id`)
}

async function uploadProductImageInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  productId: string,
  fileName: string,
): Promise<string> {
  const response = await request.fetch(resolveUrl('/api/attachments'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Cookie: `om_selected_org=${organizationId}`,
    },
    multipart: {
      entityId: PRODUCT_ENTITY_ID,
      recordId: productId,
      file: {
        name: fileName,
        mimeType: 'image/png',
        buffer: PIXEL_PNG,
      },
    },
  })
  expect(
    response.status() === 200 || response.status() === 201,
    `POST /api/attachments should succeed (got ${response.status()}: ${await response.text()})`,
  ).toBe(true)
  const body = await readJsonSafe<{ item?: { id?: string }; id?: string }>(response)
  return expectId(body?.item?.id ?? body?.id, 'POST /api/attachments should return an attachment id')
}

async function readOfferInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  offerId: string,
): Promise<{ id: string; organizationId: string; title: string; defaultMediaId: string | null; updatedAt: string }> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/catalog/offers?id=${encodeURIComponent(offerId)}&pageSize=1`,
    { token, selectedOrgId: organizationId },
  )
  expect(response.status(), `GET /api/catalog/offers should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const item = body?.items?.[0]
  expect(item, `Offer ${offerId} should exist in org ${organizationId}`).toBeTruthy()
  return {
    id: String(item!.id),
    organizationId: String(item!.organizationId ?? item!.organization_id),
    title: String(item!.title ?? ''),
    defaultMediaId: typeof item!.defaultMediaId === 'string' ? item!.defaultMediaId : null,
    updatedAt: String(item!.updatedAt ?? ''),
  }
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

test.describe('TC-CAT-14718: Save sales channel offer under All organizations (#14718)', () => {
  test('browser UI: saves default media override under All organizations for a non-home org offer', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const marker = randomUUID().slice(0, 8)
    const features = [
      'sales.channels.manage',
      'catalog.products.view',
      'catalog.products.manage',
      'catalog.pricing.view',
      'catalog.pricing.manage',
      'catalog.variants.view',
      'attachments.view',
      'attachments.manage',
      'directory.organizations.view',
    ]

    let actor: ScopedActor | null = null
    let otherOrgId: string | null = null
    let channelId: string | null = null
    let homeChannelId: string | null = null
    let productOther: string | null = null
    let productHome: string | null = null
    let offerOther: string | null = null
    let offerHome: string | null = null
    let mediaFirst: string | null = null
    let mediaSecond: string | null = null
    let priceKindId: string | null = null
    let offerPriceId: string | null = null

    try {
      actor = await createMultiOrgAdmin(request, { features, label: `cat-14718-ui-${marker}` })
      otherOrgId = expectId(actor.otherOrgId, 'Actor has a separate fixture organization')
      expect(otherOrgId).not.toBe(actor.homeOrgId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: actor.roleId,
        features,
        organizations: null,
      })

      channelId = await createInOrg(request, superadminToken, otherOrgId, '/api/sales/channels', {
        name: `QA 14718 Channel ${marker}`,
        code: `qa-14718-ch-${marker}`,
      })
      homeChannelId = await createInOrg(request, superadminToken, actor.homeOrgId, '/api/sales/channels', {
        name: `QA 14718 Home Channel ${marker}`,
        code: `qa-14718-home-${marker}`,
      })

      productOther = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/products', {
        title: `QA 14718 Other Product ${marker}`,
        sku: `QA-14718-O-${marker}`,
      })
      mediaFirst = await uploadProductImageInOrg(
        request,
        superadminToken,
        otherOrgId,
        productOther,
        `offer-img-a-${marker}.png`,
      )
      mediaSecond = await uploadProductImageInOrg(
        request,
        superadminToken,
        otherOrgId,
        productOther,
        `offer-img-b-${marker}.png`,
      )

      offerOther = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/offers', {
        title: `QA 14718 Other Offer ${marker}`,
        productId: productOther,
        channelId,
      })

      // Also attach a price override using a dedicated disposable price kind so the test
      // never relies on seeded kinds and verifies price-override sync under All organizations.
      priceKindId = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/price-kinds', {
        code: `qa-14718-pk-${marker}`,
        title: `QA 14718 Kind ${marker}`,
        displayMode: 'excluding-tax',
        currencyCode: 'USD',
      })
      offerPriceId = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/prices', {
        offerId: offerOther,
        productId: productOther,
        channelId,
        priceKindId,
        currencyCode: 'USD',
        unitPriceNet: 42,
      })

      productHome = await createInOrg(request, superadminToken, actor.homeOrgId, '/api/catalog/products', {
        title: `QA 14718 Home Product ${marker}`,
        sku: `QA-14718-H-${marker}`,
      })
      offerHome = await createInOrg(request, superadminToken, actor.homeOrgId, '/api/catalog/offers', {
        title: `QA 14718 Home Offer ${marker}`,
        productId: productHome,
        channelId: homeChannelId,
      })
      const homeBefore = await readOfferInOrg(request, superadminToken, actor.homeOrgId, offerHome)

      const editUrl = `/backend/sales/channels/${channelId}/offers/${offerOther}/edit`

      // Step 3: Save under the offer's own organization first.
      await actor.openSession(page, { selectedOrgId: otherOrgId, locale: 'en' })
      await page.goto(editUrl)
      const firstTile = page.getByRole('button', { name: new RegExp(`offer-img-a-${marker}\\.png`) })
      const secondTile = page.getByRole('button', { name: new RegExp(`offer-img-b-${marker}\\.png`) })
      await expect(firstTile).toBeVisible({ timeout: 20_000 })
      await expect(secondTile).toBeVisible({ timeout: 20_000 })

      await firstTile.click()
      await expect(firstTile).toContainText('Active')
      const saveInOrgResponse = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/catalog/offers' && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save changes', exact: true }).first().click()
      expect((await saveInOrgResponse).status()).toBe(200)
      await expect(page.getByText('Offer saved.')).toBeVisible({ timeout: 10_000 })

      const afterOrgSave = await readOfferInOrg(request, superadminToken, otherOrgId, offerOther)
      expect(afterOrgSave.defaultMediaId).toBe(mediaFirst)

      // Step 5: Switch to "All organizations", reopen the offer edit page, pick the second tile, save.
      await page.goto(editUrl)
      await expect(firstTile).toContainText('Active', { timeout: 20_000 })
      const organizationTrigger = page.getByRole('button', { name: /^Organization:/ })
      await organizationTrigger.click()
      await page.getByRole('button', { name: 'All organizations', exact: true }).click()
      await expect(organizationTrigger).toContainText('All organizations')
      await expect
        .poll(async () => (await page.context().cookies()).find((c) => c.name === 'om_selected_org')?.value)
        .toBe(ALL_ORGANIZATIONS)

      await page.reload()
      await expect(organizationTrigger).toContainText('All organizations')
      await expect(firstTile).toContainText('Active', { timeout: 20_000 })

      await secondTile.click()
      await expect(secondTile).toContainText('Active')

      const saveAllOrgsOfferPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/catalog/offers' && res.request().method() === 'PUT',
      )
      const saveAllOrgsPricePromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/catalog/prices' && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save changes', exact: true }).first().click()

      const offerSaveRes = await saveAllOrgsOfferPromise
      expect(offerSaveRes.status(), await offerSaveRes.text()).toBe(200)
      expect(
        (await offerSaveRes.request().allHeaders()).cookie
          ?.split(';')
          .some((c) => c.trim() === `om_selected_org=${ALL_ORGANIZATIONS}`),
      ).toBe(true)

      const priceSaveRes = await saveAllOrgsPricePromise
      expect(priceSaveRes.status(), await priceSaveRes.text()).toBe(200)

      await expect(page.getByText('Offer saved.')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Organization context is required.')).toHaveCount(0)

      // Step 6: Verify persisted state both via API and after reopening the offer edit page under All organizations.
      const afterAllOrgsSave = await readOfferInOrg(request, superadminToken, otherOrgId, offerOther)
      expect(afterAllOrgsSave.defaultMediaId).toBe(mediaSecond)
      expect(afterAllOrgsSave.organizationId).toBe(otherOrgId)

      const homeAfter = await readOfferInOrg(request, superadminToken, actor.homeOrgId, offerHome)
      expect(homeAfter).toEqual(homeBefore)

      await page.goto(editUrl)
      await expect(organizationTrigger).toContainText('All organizations')
      await expect(secondTile).toContainText('Active', { timeout: 20_000 })
    } finally {
      if (actor) {
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/prices', offerPriceId)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/price-kinds', priceKindId)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/offers', offerOther)
        await deleteInOrg(request, superadminToken, actor.homeOrgId, '/api/catalog/offers', offerHome)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/attachments', mediaFirst)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/attachments', mediaSecond)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/products', productOther)
        await deleteInOrg(request, superadminToken, actor.homeOrgId, '/api/catalog/products', productHome)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/sales/channels', channelId)
        await deleteInOrg(request, superadminToken, actor.homeOrgId, '/api/sales/channels', homeChannelId)
        await actor.cleanup()
      }
    }
  })

  test('API: PUT /api/catalog/offers works without organizationId under All organizations and blocks restricted actors', async ({
    request,
  }) => {
    test.setTimeout(60_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const marker = randomUUID().slice(0, 8)
    const features = ['sales.channels.manage', 'catalog.products.view', 'catalog.products.manage']

    let owner: ScopedActor | null = null
    let restricted: ScopedActor | null = null
    let emptyScopeActor: ScopedActor | null = null
    let otherOrgId: string | null = null
    let channelId: string | null = null
    let productId: string | null = null
    let offerId: string | null = null

    try {
      owner = await createMultiOrgAdmin(request, { features, label: `cat-14718-api-${marker}` })
      otherOrgId = expectId(owner.otherOrgId, 'Owner has a separate organization')
      await setRoleAclFeatures(request, superadminToken, {
        roleId: owner.roleId,
        features,
        organizations: null,
      })

      channelId = await createInOrg(request, superadminToken, otherOrgId, '/api/sales/channels', {
        name: `QA 14718 API Channel ${marker}`,
        code: `qa-14718-api-ch-${marker}`,
      })
      productId = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/products', {
        title: `QA 14718 API Product ${marker}`,
        sku: `QA-14718-API-${marker}`,
      })
      offerId = await createInOrg(request, superadminToken, otherOrgId, '/api/catalog/offers', {
        title: `Initial Offer ${marker}`,
        productId,
        channelId,
      })

      // 1. Direct PUT without organizationId under All organizations succeeds for tenant admin.
      const updateTitle = `Updated Under All Orgs ${marker}`
      const directUpdate = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: owner.token,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { id: offerId, title: updateTitle },
      })
      expect(directUpdate.status(), await directUpdate.text()).toBe(200)

      const updated = await readOfferInOrg(request, superadminToken, otherOrgId, offerId)
      expect(updated.title).toBe(updateTitle)
      expect(updated.organizationId).toBe(otherOrgId)

      // 2. Stale optimistic-lock header still returns 409 for authorized admin under All organizations.
      const staleUpdate = await apiRequest(request, 'PUT', '/api/catalog/offers', {
        token: owner.token,
        headers: {
          Cookie: `om_selected_org=${ALL_ORGANIZATIONS}`,
          [OPTIMISTIC_LOCK_HEADER]: '2020-01-01T00:00:00.000Z',
        },
        data: { id: offerId, title: `Stale ${marker}` },
      })
      expect(staleUpdate.status(), 'Stale optimistic-lock header must return 409').toBe(409)

      // 3. Superadmin positive control under All organizations without organizationId.
      const superadminTitle = `Superadmin Updated ${marker}`
      const superadminUpdate = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { id: offerId, title: superadminTitle },
      })
      expect(superadminUpdate.status(), await superadminUpdate.text()).toBe(200)
      const afterSuperadmin = await readOfferInOrg(request, superadminToken, otherOrgId, offerId)
      expect(afterSuperadmin.title).toBe(superadminTitle)

      // 4. Restricted actor cannot update or learn the foreign offer's real updatedAt
      //    under All organizations, and invalid org selection is rejected with 422.
      restricted = await createMinimalRoleUser(request, {
        features,
        organizations: 'home+other',
        label: `cat-14718-restricted-${marker}`,
      })
      expect(restricted.homeOrgId).not.toBe(otherOrgId)
      expect(restricted.otherOrgId).not.toBe(otherOrgId)

      const deniedWithoutHeader = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: restricted.token,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { id: offerId, title: `Forbidden No Header ${marker}` },
      })
      expect(deniedWithoutHeader.status(), 'Restricted actor must receive 404 for a foreign offer').toBe(404)

      const probeTimestamp = '2020-01-01T00:00:00.000Z'
      const probeWithoutOrg = await apiRequest(request, 'PUT', '/api/catalog/offers', {
        token: restricted.token,
        headers: {
          Cookie: `om_selected_org=${ALL_ORGANIZATIONS}`,
          [OPTIMISTIC_LOCK_HEADER]: probeTimestamp,
        },
        data: { id: offerId, title: `Forbidden Probe ${marker}` },
      })
      expect(probeWithoutOrg.status(), 'Record-gone conflict must answer 409').toBe(409)
      const probeBody = await readJsonSafe<{ currentUpdatedAt?: string }>(probeWithoutOrg)
      // Must echo the caller's own expected timestamp, matching a nonexistent UUID (zero oracle).
      expect(probeBody?.currentUpdatedAt).toBe(probeTimestamp)
      expect(probeBody?.currentUpdatedAt).not.toBe(afterSuperadmin.updatedAt)

      const probeMissingUuid = await apiRequest(request, 'PUT', '/api/catalog/offers', {
        token: restricted.token,
        headers: {
          Cookie: `om_selected_org=${ALL_ORGANIZATIONS}`,
          [OPTIMISTIC_LOCK_HEADER]: probeTimestamp,
        },
        data: { id: randomUUID(), title: `Missing Probe ${marker}` },
      })
      expect(probeMissingUuid.status(), 'Nonexistent UUID with lock header must match foreign-org response').toBe(409)
      const missingBody = await readJsonSafe<{ currentUpdatedAt?: string }>(probeMissingUuid)
      expect(missingBody?.currentUpdatedAt).toBe(probeTimestamp)

      const probeWithForeignOrg = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: restricted.token,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { id: offerId, organizationId: otherOrgId, title: `Forbidden Direct ${marker}` },
      })
      expect(probeWithForeignOrg.status(), 'Passing unauthorized organizationId must return 403').toBe(403)

      const invalidOrgSelection = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: restricted.token,
        selectedOrgId: otherOrgId,
        data: { id: offerId, title: `Invalid Selection ${marker}` },
      })
      expect(invalidOrgSelection.status(), 'Selecting a foreign org cookie must return 422').toBe(422)
      const invalidSelectionBody = await readJsonSafe<{ code?: string }>(invalidOrgSelection)
      expect(invalidSelectionBody?.code).toBe('organization_selection_invalid')

      // 5. Empty-organization-scope actor is rejected with 403.
      emptyScopeActor = await createMinimalRoleUser(request, {
        features,
        label: `cat-14718-empty-${marker}`,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyScopeActor.roleId,
        features,
        organizations: [],
      })
      const emptyScopeUpdate = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/offers', {
        token: emptyScopeActor.token,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { id: offerId, title: `Empty Scope ${marker}` },
      })
      expect(emptyScopeUpdate.status(), 'Empty organization scope must return 403').toBe(403)

      const afterDenied = await readOfferInOrg(request, superadminToken, otherOrgId, offerId)
      expect(afterDenied.title).toBe(superadminTitle)
    } finally {
      if (emptyScopeActor) {
        await emptyScopeActor.cleanup().catch(() => undefined)
      }
      if (restricted) {
        await restricted.cleanup().catch(() => undefined)
      }
      if (owner) {
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/offers', offerId)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/catalog/products', productId)
        await deleteInOrg(request, superadminToken, otherOrgId, '/api/sales/channels', channelId)
        await owner.cleanup()
      }
    }
  })
})
