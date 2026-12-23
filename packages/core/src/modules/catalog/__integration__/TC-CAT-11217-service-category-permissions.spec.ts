import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCategoryFixture,
  deleteCatalogCategoryIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CAT-11217: Catalog services category field without `catalog.categories.view`.
 *
 * Verifies:
 * - A role with `catalog.services.view` (plus currencies/dictionaries view) and no
 *   `catalog.categories.view` sees the service's real category on edit without calling
 *   `/api/catalog/categories` and without an access-denied message.
 * - A role with `catalog.services.manage` (plus services/currencies/dictionaries view) and no
 *   `catalog.categories.view` sees no category error or access-denied message on create,
 *   can create a service without a category, sees the existing category on edit, preserves it
 *   when saving another field, and can clear it to "No category".
 * - A role with `catalog.services.manage` AND `catalog.categories.view` loads the category tree
 *   and can assign/change categories on create and edit.
 */
export const integrationMeta = { dependsOnModules: ['catalog'] }

const SERVICES_PATH = '/api/catalog/services'
const PASSWORD = 'QaValid1!Pass'

type ServiceRow = {
  id: string
  title?: string | null
  category_id?: string | null
  category?: { id: string; name: string; slug: string | null } | null
}

async function readService(request: APIRequestContext, token: string, id: string): Promise<ServiceRow> {
  const response = await apiRequest(request, 'GET', `${SERVICES_PATH}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status(), `GET ${SERVICES_PATH}?id=${id} should return 200`).toBe(200)
  const items = (await readJsonSafe<{ items?: ServiceRow[] }>(response))?.items ?? []
  expect(items.length, `expected service ${id}`).toBe(1)
  return items[0]
}

async function loginAs(page: Page, email: string, password: string, tenantId: string, organizationId: string) {
  await page.context().clearCookies()
  const response = await page.request.post('/api/auth/login', {
    form: { email, password },
  })
  expect(response.ok(), `login failed for ${email}`).toBe(true)
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'locale', value: 'en', url: baseUrl },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl },
    { name: 'om_selected_org', value: organizationId, url: baseUrl },
  ])
}

async function waitForCategoryPermissionCheck(page: Page) {
  await page.waitForResponse((res) => {
    if (!res.url().includes('/api/auth/feature-check') || res.status() !== 200) return false
    const body = res.request().postData() ?? ''
    return body.includes('catalog.categories.view')
  })
}

test.describe('TC-CAT-11217: catalog service category permissions', () => {
  test('handles service create and edit cleanly with and without catalog.categories.view', async ({ page, request }, testInfo) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = `${Date.now()}${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const categoryNameA = `QA Services A ${stamp}`
    const categoryNameB = `QA Services B ${stamp}`
    const archivedCategoryName = `QA Services Archived ${stamp}`

    let categoryAId: string | null = null
    let categoryBId: string | null = null
    let archivedCategoryId: string | null = null
    let serviceId: string | null = null
    let archivedCatServiceId: string | null = null
    let createdWithoutCatId: string | null = null
    let viewerRoleId: string | null = null
    let viewerUserId: string | null = null
    let restrictedMgrRoleId: string | null = null
    let restrictedMgrUserId: string | null = null
    let fullMgrRoleId: string | null = null
    let fullMgrUserId: string | null = null

    try {
      categoryAId = await createCategoryFixture(request, adminToken, { name: categoryNameA })
      categoryBId = await createCategoryFixture(request, adminToken, { name: categoryNameB })

      const serviceRes = await apiRequest(request, 'POST', SERVICES_PATH, {
        token: adminToken,
        data: {
          title: `QA Service ${stamp}`,
          categoryId: categoryAId,
          defaultPriceAmount: 100,
          defaultPriceCurrencyCode: 'USD',
        },
      })
      expect(serviceRes.status()).toBe(201)
      serviceId = expectId((await readJsonSafe<{ id?: string }>(serviceRes))?.id, 'service fixture')

      viewerRoleId = await createRoleFixture(request, superadminToken, { name: `QA 11217 Viewer ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewerRoleId,
        features: ['catalog.services.view', 'currencies.view', 'dictionaries.view'],
        organizations: [organizationId],
      })
      const viewerEmail = `qa-11217-viewer-${stamp}@test.invalid`
      viewerUserId = await createUserFixture(request, superadminToken, {
        email: viewerEmail,
        password: PASSWORD,
        organizationId,
        roles: [viewerRoleId],
      })

      restrictedMgrRoleId = await createRoleFixture(request, superadminToken, { name: `QA 11217 Mgr NoCat ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedMgrRoleId,
        features: ['catalog.services.view', 'catalog.services.manage', 'currencies.view', 'dictionaries.view'],
        organizations: [organizationId],
      })
      const restrictedMgrEmail = `qa-11217-mgr-nocat-${stamp}@test.invalid`
      restrictedMgrUserId = await createUserFixture(request, superadminToken, {
        email: restrictedMgrEmail,
        password: PASSWORD,
        organizationId,
        roles: [restrictedMgrRoleId],
      })

      fullMgrRoleId = await createRoleFixture(request, superadminToken, { name: `QA 11217 Mgr Full ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: fullMgrRoleId,
        features: ['catalog.services.view', 'catalog.services.manage', 'catalog.categories.view', 'currencies.view', 'dictionaries.view'],
        organizations: [organizationId],
      })
      const fullMgrEmail = `qa-11217-mgr-full-${stamp}@test.invalid`
      fullMgrUserId = await createUserFixture(request, superadminToken, {
        email: fullMgrEmail,
        password: PASSWORD,
        organizationId,
        roles: [fullMgrRoleId],
      })

      const categoryRequests: string[] = []
      const trackCategoryRequest = (req: { url: () => string }) => {
        if (req.url().includes('/api/catalog/categories')) categoryRequests.push(req.url())
      }

      // 1. View-only user without catalog.categories.view sees the real category name and no access-denied message
      await loginAs(page, viewerEmail, PASSWORD, tenantId, organizationId)
      page.on('request', trackCategoryRequest)
      const viewerCheck = waitForCategoryPermissionCheck(page)
      await page.goto(`/backend/catalog/services/${serviceId}/edit`)
      await viewerCheck
      const viewerCategorySelect = page.locator('select#categoryId')
      await expect(viewerCategorySelect).toHaveValue(categoryAId)
      await expect(viewerCategorySelect.locator('option:checked')).toHaveText(categoryNameA)
      await expect(page.getByText('catalog.categories.view')).toHaveCount(0)
      await expect(page.getByText(/access denied/i)).toHaveCount(0)
      await expect(page.getByText(/failed to load categories/i)).toHaveCount(0)
      expect(categoryRequests).toEqual([])
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('viewer-edit-category.png'), fullPage: true })
      }

      // 2. Manager without catalog.categories.view on create: no 403, no "Failed to load categories", can save without category
      categoryRequests.length = 0
      await loginAs(page, restrictedMgrEmail, PASSWORD, tenantId, organizationId)
      const createCheck = waitForCategoryPermissionCheck(page)
      await page.goto('/backend/catalog/services/create')
      await createCheck
      const createSelect = page.locator('select#categoryId')
      await expect(createSelect).toBeDisabled()
      await expect(createSelect).toHaveValue('')
      await expect(page.getByText('Assigning a category requires the catalog.categories.view permission.')).toBeVisible()
      await expect(page.getByText(/failed to load categories/i)).toHaveCount(0)
      await expect(page.getByText(/access denied/i)).toHaveCount(0)
      expect(categoryRequests).toEqual([])
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('restricted-manager-create.png'), fullPage: true })
      }

      const createdTitle = `QA NoCat Create ${stamp}`
      await page.locator('[data-crud-field-id="title"] input').fill(createdTitle)
      const createResponsePromise = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Create', exact: true }).last().click()
      const createResponse = await createResponsePromise
      expect(createResponse.status()).toBe(201)
      createdWithoutCatId = expectId((await createResponse.json() as { id?: string }).id, 'created service')
      expect((await readService(request, adminToken, createdWithoutCatId)).category_id ?? null).toBeNull()

      // 3. Manager without catalog.categories.view on edit: sees real category + keep/clear hint, preserves on title edit, clears to No category
      categoryRequests.length = 0
      const editCheck = waitForCategoryPermissionCheck(page)
      await page.goto(`/backend/catalog/services/${serviceId}/edit`)
      await editCheck
      const editSelect = page.locator('select#categoryId')
      await expect(editSelect).toBeEnabled()
      await expect(editSelect).toHaveValue(categoryAId)
      await expect(editSelect.locator('option:checked')).toHaveText(categoryNameA)
      await expect(page.getByText(
        'You can keep or clear the current category. Choosing a different category requires the catalog.categories.view permission.',
      )).toBeVisible()
      await expect(page.getByText(/access denied/i)).toHaveCount(0)
      expect(categoryRequests).toEqual([])

      await page.locator('[data-crud-field-id="title"] input').fill(`QA Service Updated ${stamp}`)
      const preserveSave = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).last().click()
      const preserveSaveRes = await preserveSave
      expect(preserveSaveRes.status()).toBe(200)
      expect(JSON.parse(preserveSaveRes.request().postData() ?? '{}')).not.toHaveProperty('categoryId')
      expect((await readService(request, adminToken, serviceId)).category_id).toBe(categoryAId)

      const clearCheck = waitForCategoryPermissionCheck(page)
      await page.goto(`/backend/catalog/services/${serviceId}/edit`)
      await clearCheck
      await expect(page.locator('select#categoryId')).toHaveValue(categoryAId)
      await page.locator('select#categoryId').selectOption('')
      const clearSave = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).last().click()
      const clearSaveRes = await clearSave
      expect(clearSaveRes.status()).toBe(200)
      expect(JSON.parse(clearSaveRes.request().postData() ?? '{}')).toHaveProperty('categoryId', null)
      expect((await readService(request, adminToken, serviceId)).category_id ?? null).toBeNull()

      // 3b. Manager editing a service whose assigned category was archived preserves the reference on unrelated edits and can clear it
      archivedCategoryId = await createCategoryFixture(request, adminToken, { name: archivedCategoryName })
      const archivedServiceRes = await apiRequest(request, 'POST', SERVICES_PATH, {
        token: adminToken,
        data: {
          title: `QA Archived Cat Service ${stamp}`,
          categoryId: archivedCategoryId,
          defaultPriceAmount: 150,
          defaultPriceCurrencyCode: 'USD',
        },
      })
      expect(archivedServiceRes.status()).toBe(201)
      archivedCatServiceId = expectId((await readJsonSafe<{ id?: string }>(archivedServiceRes))?.id, 'archived-category service fixture')
      await deleteCatalogCategoryIfExists(request, adminToken, archivedCategoryId)

      categoryRequests.length = 0
      const archivedEditCheck = waitForCategoryPermissionCheck(page)
      await page.goto(`/backend/catalog/services/${archivedCatServiceId}/edit`)
      await archivedEditCheck
      const archivedSelect = page.locator('select#categoryId')
      await expect(archivedSelect).toBeEnabled()
      await expect(archivedSelect).toHaveValue(archivedCategoryId)
      expect(categoryRequests).toEqual([])

      await page.locator('[data-crud-field-id="title"] input').fill(`QA Archived Cat Service Renamed ${stamp}`)
      const archivedPreserveSave = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).last().click()
      const archivedPreserveRes = await archivedPreserveSave
      expect(archivedPreserveRes.status()).toBe(200)
      expect(JSON.parse(archivedPreserveRes.request().postData() ?? '{}')).not.toHaveProperty('categoryId')
      expect((await readService(request, adminToken, archivedCatServiceId)).category_id).toBe(archivedCategoryId)

      const archivedClearCheck = waitForCategoryPermissionCheck(page)
      await page.goto(`/backend/catalog/services/${archivedCatServiceId}/edit`)
      await archivedClearCheck
      await page.locator('select#categoryId').selectOption('')
      const archivedClearSave = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).last().click()
      const archivedClearRes = await archivedClearSave
      expect(archivedClearRes.status()).toBe(200)
      expect(JSON.parse(archivedClearRes.request().postData() ?? '{}')).toHaveProperty('categoryId', null)
      expect((await readService(request, adminToken, archivedCatServiceId)).category_id ?? null).toBeNull()
      page.off('request', trackCategoryRequest)

      // 4. Manager WITH catalog.categories.view loads category tree and assigns a new category
      await loginAs(page, fullMgrEmail, PASSWORD, tenantId, organizationId)
      const treeLoaded = page.waitForResponse(
        (res) => res.url().includes('/api/catalog/categories?view=tree') && res.status() === 200,
      )
      await page.goto(`/backend/catalog/services/${serviceId}/edit`)
      await treeLoaded
      const fullSelect = page.locator('select#categoryId')
      await expect(fullSelect).toBeEnabled()
      await fullSelect.selectOption(categoryBId)
      const assignSave = page.waitForResponse(
        (res) => res.url().includes(SERVICES_PATH) && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).last().click()
      expect((await assignSave).status()).toBe(200)
      expect((await readService(request, adminToken, serviceId)).category_id).toBe(categoryBId)
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.goto(`/backend/catalog/services/${serviceId}/edit`)
        await expect(page.locator('select#categoryId')).toHaveValue(categoryBId)
        await page.screenshot({ path: testInfo.outputPath('full-manager-assigned.png'), fullPage: true })
      }
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, SERVICES_PATH, archivedCatServiceId)
      await deleteGeneralEntityIfExists(request, adminToken, SERVICES_PATH, createdWithoutCatId)
      await deleteGeneralEntityIfExists(request, adminToken, SERVICES_PATH, serviceId)
      await deleteUserIfExists(request, superadminToken, viewerUserId)
      await deleteUserIfExists(request, superadminToken, restrictedMgrUserId)
      await deleteUserIfExists(request, superadminToken, fullMgrUserId)
      await deleteRoleIfExists(request, superadminToken, viewerRoleId)
      await deleteRoleIfExists(request, superadminToken, restrictedMgrRoleId)
      await deleteRoleIfExists(request, superadminToken, fullMgrRoleId)
      await deleteCatalogCategoryIfExists(request, adminToken, archivedCategoryId)
      await deleteCatalogCategoryIfExists(request, adminToken, categoryAId)
      await deleteCatalogCategoryIfExists(request, adminToken, categoryBId)
    }
  })
})
