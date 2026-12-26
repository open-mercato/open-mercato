import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { ensureEnglishLocale, escapeForRegex } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const MISMATCH_MESSAGE = 'The selected variant does not belong to the selected product.'
const MISMATCH_MESSAGE_PL = 'Wybrany wariant nie należy do wybranego produktu.'

type ErrorBody = { error?: string; fieldErrors?: Record<string, string> }
type ProfileListResponse = { items?: Array<{ id?: string; catalog_variant_id?: string | null }> }

type CatalogFixtures = {
  productIds: string[]
  variantIds: string[]
  profileIds: string[]
}

async function createCatalogPair(
  request: APIRequestContext,
  token: string,
  fixtures: CatalogFixtures,
  label: string,
  suffix: string,
) {
  const title = `QA profile scope ${label} ${suffix}`
  const productId = await createProductFixture(request, token, { title, sku: `QA-PSC-${label}-${suffix}` })
  fixtures.productIds.push(productId)
  const variantSku = `QA-PSC-${label}-V-${suffix}`
  const variantId = await createVariantFixture(request, token, {
    productId,
    name: `QA profile scope variant ${label} ${suffix}`,
    sku: variantSku,
  })
  fixtures.variantIds.push(variantId)
  return { productId, variantId, title, variantSku }
}

async function cleanupFixtures(request: APIRequestContext, token: string | null, fixtures: CatalogFixtures) {
  if (!token) return
  for (const profileId of fixtures.profileIds) {
    await deleteGeneralEntityIfExists(request, token, '/api/wms/inventory-profiles', profileId)
  }
  for (const variantId of fixtures.variantIds) {
    const profiles = await listProfilesForVariant(request, token, variantId).catch(() => [])
    for (const profile of profiles) {
      await deleteGeneralEntityIfExists(request, token, '/api/wms/inventory-profiles', profile.id ?? null)
    }
    await deleteGeneralEntityIfExists(request, token, '/api/catalog/variants', variantId)
  }
  for (const productId of fixtures.productIds) {
    await deleteCatalogProductIfExists(request, token, productId)
  }
}

async function listProfilesForVariant(request: APIRequestContext, token: string, variantId: string) {
  const response = await apiRequest(
    request,
    'GET',
    `/api/wms/inventory-profiles?catalogVariantId=${encodeURIComponent(variantId)}&page=1&pageSize=10`,
    { token },
  )
  expect(response.ok(), `GET inventory profiles should succeed: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<ProfileListResponse>(response)
  return body?.items ?? []
}

async function pickComboboxOption(page: Page, dialog: Locator, fieldId: string, query: string) {
  const input = dialog.locator(`[data-crud-field-id="${fieldId}"] input`).first()
  await expect(input).toBeEnabled({ timeout: 10_000 })
  await input.click()
  await input.fill(query)
  const option = page.getByRole('option', { name: new RegExp(escapeForRegex(query), 'i') }).first()
  await expect(option).toBeVisible({ timeout: 15_000 })
  await option.click()
  await expect(input).toHaveValue(query, { timeout: 5_000 })
  if ((await input.getAttribute('aria-expanded')) === 'true') {
    await input.press('Escape')
  }
  await input.press('Tab')
}

/**
 * TC-WMS-PROFILE-SCOPE-001: an inventory profile's variant must belong to its product.
 */
test.describe('TC-WMS-PROFILE-SCOPE-001: inventory profile variant must belong to its product', () => {
  test('API rejects a variant of another product on create and update', async ({ request }) => {
    let token: string | null = null
    const fixtures: CatalogFixtures = { productIds: [], variantIds: [], profileIds: [] }

    try {
      token = await getAuthToken(request, 'admin')
      const scope = getTokenScope(token)
      const suffix = randomUUID().slice(0, 8)
      const pairA = await createCatalogPair(request, token, fixtures, 'A', suffix)
      const pairB = await createCatalogPair(request, token, fixtures, 'B', suffix)
      const baseProfile = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      }

      const mismatched = await apiRequest(request, 'POST', '/api/wms/inventory-profiles', {
        token,
        data: { ...baseProfile, catalogProductId: pairA.productId, catalogVariantId: pairB.variantId },
      })
      expect(mismatched.status()).toBe(422)
      const mismatchedBody = await readJsonSafe<ErrorBody>(mismatched)
      expect(mismatchedBody?.error).toBe(MISMATCH_MESSAGE)
      expect(mismatchedBody?.fieldErrors?.catalogVariantId).toBe(MISMATCH_MESSAGE)
      expect(await listProfilesForVariant(request, token, pairB.variantId)).toHaveLength(0)

      const mismatchedPl = await apiRequest(request, 'POST', '/api/wms/inventory-profiles', {
        token,
        data: { ...baseProfile, catalogProductId: pairA.productId, catalogVariantId: pairB.variantId },
        headers: { 'Accept-Language': 'pl' },
      })
      expect(mismatchedPl.status()).toBe(422)
      expect((await readJsonSafe<ErrorBody>(mismatchedPl))?.fieldErrors?.catalogVariantId).toBe(MISMATCH_MESSAGE_PL)

      const matched = await apiRequest(request, 'POST', '/api/wms/inventory-profiles', {
        token,
        data: { ...baseProfile, catalogProductId: pairA.productId, catalogVariantId: pairA.variantId },
      })
      expect(matched.ok(), `matched create should succeed: ${matched.status()}`).toBeTruthy()
      const profileId = expectId((await readJsonSafe<{ id?: string }>(matched))?.id, 'Missing inventory profile id')
      fixtures.profileIds.push(profileId)

      const updateToOtherVariant = await apiRequest(request, 'PUT', '/api/wms/inventory-profiles', {
        token,
        data: { id: profileId, catalogVariantId: pairB.variantId },
      })
      expect(updateToOtherVariant.status()).toBe(422)
      expect((await readJsonSafe<ErrorBody>(updateToOtherVariant))?.fieldErrors?.catalogVariantId).toBe(MISMATCH_MESSAGE)

      const stillA = await listProfilesForVariant(request, token, pairA.variantId)
      expect(stillA.map((row) => row.id)).toEqual([profileId])
      expect(await listProfilesForVariant(request, token, pairB.variantId)).toHaveLength(0)
    } finally {
      await cleanupFixtures(request, token, fixtures)
    }
  })

  test('configuration dialog offers only the variants of the selected product', async ({ page, request }) => {
    test.slow()
    let token: string | null = null
    const fixtures: CatalogFixtures = { productIds: [], variantIds: [], profileIds: [] }

    try {
      token = await getAuthToken(request, 'admin')
      const suffix = randomUUID().slice(0, 8)
      const pairA = await createCatalogPair(request, token, fixtures, 'A', suffix)
      const pairB = await createCatalogPair(request, token, fixtures, 'B', suffix)

      await ensureEnglishLocale(page)
      await login(page, 'admin')
      await page.goto('/backend/config/wms')
      await page.getByRole('button', { name: 'Add profile', exact: true }).first().click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'Create inventory profile' })
      await expect(dialog).toBeVisible({ timeout: 15_000 })

      const variantInput = dialog.locator('[data-crud-field-id="catalogVariantId"] input').first()
      await expect(variantInput).toBeDisabled()

      await pickComboboxOption(page, dialog, 'catalogProductId', pairA.title)
      await expect(variantInput).toBeEnabled()
      const otherProductLookup = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/wms/catalog-variant-labels' && url.searchParams.get('search') === pairB.variantSku
      })
      await variantInput.click()
      await variantInput.fill(pairB.variantSku)
      const lookupResponse = await otherProductLookup
      expect(new URL(lookupResponse.url()).searchParams.get('productId')).toBe(pairA.productId)
      const lookupBody = (await lookupResponse.json()) as { items?: unknown[] }
      expect(lookupBody.items).toEqual([])
      await pickComboboxOption(page, dialog, 'catalogVariantId', pairA.variantSku)

      await pickComboboxOption(page, dialog, 'catalogProductId', pairB.title)
      await expect(variantInput).toHaveValue('')
      await pickComboboxOption(page, dialog, 'catalogVariantId', pairB.variantSku)

      const saveResponse = page.waitForResponse(
        (response) => response.url().includes('/api/wms/inventory-profiles') && response.request().method() === 'POST',
      )
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      expect((await saveResponse).ok()).toBeTruthy()
      await expect(dialog).toBeHidden({ timeout: 10_000 })
      expect(await listProfilesForVariant(request, token, pairB.variantId)).toHaveLength(1)
      expect(await listProfilesForVariant(request, token, pairA.variantId)).toHaveLength(0)
    } finally {
      await cleanupFixtures(request, token, fixtures)
    }
  })
})
