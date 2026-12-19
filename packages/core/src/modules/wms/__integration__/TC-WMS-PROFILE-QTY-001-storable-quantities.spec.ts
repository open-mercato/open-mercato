import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { ensureEnglishLocale, escapeForRegex } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

const PROFILES_PATH = '/api/wms/inventory-profiles'
const TOO_LARGE_MESSAGE = 'Enter a value no greater than 999,999,999,999.9999.'
const TOO_LARGE_MESSAGE_PL = 'Wpisz wartość nie większą niż 999 999 999 999,9999.'

type ValidationBody = { error?: string; details?: Array<{ path?: unknown[]; message?: string }> }
type ProfileListResponse = { items?: Array<{ id?: string; reorder_point?: string | number | null }> }

type Fixtures = { productIds: string[]; profileIds: string[] }

async function createProduct(request: APIRequestContext, token: string, fixtures: Fixtures, title: string) {
  const response = await apiRequest(request, 'POST', '/api/catalog/products', {
    token,
    data: { title, sku: `QA-PQ-${randomUUID().slice(0, 8)}` },
  })
  expect(response.status(), 'product fixture should be created').toBe(201)
  const productId = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'Missing product id')
  fixtures.productIds.push(productId)
  return productId
}

async function listProfilesForProduct(request: APIRequestContext, token: string, productId: string) {
  const response = await apiRequest(
    request,
    'GET',
    `${PROFILES_PATH}?catalogProductId=${encodeURIComponent(productId)}&page=1&pageSize=10`,
    { token },
  )
  expect(response.ok(), `GET inventory profiles should succeed: ${response.status()}`).toBeTruthy()
  return (await readJsonSafe<ProfileListResponse>(response))?.items ?? []
}

async function cleanupFixtures(request: APIRequestContext, token: string | null, fixtures: Fixtures) {
  if (!token) return
  for (const productId of fixtures.productIds) {
    const profiles = await listProfilesForProduct(request, token, productId).catch(() => [])
    for (const profile of profiles) {
      if (profile.id && !fixtures.profileIds.includes(profile.id)) fixtures.profileIds.push(profile.id)
    }
  }
  for (const profileId of fixtures.profileIds) {
    await deleteGeneralEntityIfExists(request, token, PROFILES_PATH, profileId)
  }
  for (const productId of fixtures.productIds) {
    await deleteGeneralEntityIfExists(request, token, '/api/catalog/products', productId)
  }
}

function expectTooLarge(body: ValidationBody | null, field: string, message: string) {
  expect(body?.details).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: [field], message })]),
  )
}

async function pickProduct(page: Page, dialog: Locator, query: string) {
  const input = dialog.locator('[data-crud-field-id="catalogProductId"] input').first()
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
 * TC-WMS-PROFILE-QTY-001: reorder point and safety stock above what numeric(16,4) can hold
 * are rejected as field validation errors instead of failing at flush with a 500 (#13127).
 */
test.describe('TC-WMS-PROFILE-QTY-001: inventory profile quantities must fit the column', () => {
  test('API rejects oversized reorder point and safety stock on create and update', async ({ request }) => {
    let token: string | null = null
    const fixtures: Fixtures = { productIds: [], profileIds: [] }

    try {
      token = await getAuthToken(request, 'admin')
      const productId = await createProduct(request, token, fixtures, `QA profile qty ${randomUUID().slice(0, 8)}`)
      const baseProfile = { catalogProductId: productId, defaultUom: 'pcs', defaultStrategy: 'fifo' }

      for (const field of ['reorderPoint', 'safetyStock']) {
        const oversized = await apiRequest(request, 'POST', PROFILES_PATH, {
          token,
          data: { ...baseProfile, [field]: 1e13 },
        })
        expect(oversized.status()).toBe(400)
        expectTooLarge(await readJsonSafe<ValidationBody>(oversized), field, TOO_LARGE_MESSAGE)
      }

      const oversizedPl = await apiRequest(request, 'POST', PROFILES_PATH, {
        token,
        data: { ...baseProfile, reorderPoint: 1e13 },
        headers: { 'Accept-Language': 'pl' },
      })
      expect(oversizedPl.status()).toBe(400)
      expectTooLarge(await readJsonSafe<ValidationBody>(oversizedPl), 'reorderPoint', TOO_LARGE_MESSAGE_PL)
      expect(await listProfilesForProduct(request, token, productId)).toHaveLength(0)

      const boundary = await apiRequest(request, 'POST', PROFILES_PATH, {
        token,
        data: { ...baseProfile, reorderPoint: 999999999999.9999, safetyStock: 999999999999.9999 },
      })
      expect(boundary.status()).toBe(201)
      const profileId = expectId((await readJsonSafe<{ id?: string }>(boundary))?.id, 'Missing inventory profile id')
      fixtures.profileIds.push(profileId)

      const oversizedUpdate = await apiRequest(request, 'PUT', PROFILES_PATH, {
        token,
        data: { id: profileId, safetyStock: '10000000000000' },
      })
      expect(oversizedUpdate.status()).toBe(400)
      expectTooLarge(await readJsonSafe<ValidationBody>(oversizedUpdate), 'safetyStock', TOO_LARGE_MESSAGE)

      const stored = await listProfilesForProduct(request, token, productId)
      expect(stored).toHaveLength(1)
      expect(Number(stored[0]?.reorder_point)).toBe(999999999999.9999)
    } finally {
      await cleanupFixtures(request, token, fixtures)
    }
  })

  test('configuration dialog shows the translated field error and sends nothing', async ({ page, request }) => {
    test.slow()
    let token: string | null = null
    const fixtures: Fixtures = { productIds: [], profileIds: [] }

    try {
      token = await getAuthToken(request, 'admin')
      const title = `QA profile qty ui ${randomUUID().slice(0, 8)}`
      const productId = await createProduct(request, token, fixtures, title)

      await ensureEnglishLocale(page)
      await login(page, 'admin')
      await page.goto('/backend/config/wms')
      await page.getByRole('button', { name: 'Add profile', exact: true }).first().click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'Create inventory profile' })
      await expect(dialog).toBeVisible({ timeout: 15_000 })

      await pickProduct(page, dialog, title)
      await dialog.getByLabel('Reorder point', { exact: false }).fill('10000000000000')

      const profilePosts: string[] = []
      page.on('request', (sent) => {
        if (sent.url().includes(PROFILES_PATH) && sent.method() === 'POST') profilePosts.push(sent.url())
      })
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()

      await expect(dialog.getByText(TOO_LARGE_MESSAGE).first()).toBeVisible({ timeout: 10_000 })
      await expect(dialog).toBeVisible()
      expect(profilePosts).toHaveLength(0)
      expect(await listProfilesForProduct(request, token, productId)).toHaveLength(0)
    } finally {
      await cleanupFixtures(request, token, fixtures)
    }
  })
})
