import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

type OptionSchemaRecord = {
  id: string
  name: string
  code: string | null
  description?: string | null
  metadata?: Record<string, unknown> | null
  schema?: {
    version?: number
    name?: string
    options?: Array<{
      code?: string
      label?: string
      inputType?: string
      choices?: Array<{ code?: string; label?: string }>
    }>
  } | null
}

type ProductRecord = {
  id: string
  title?: string
  option_schema_id?: string | null
  optionSchemaId?: string | null
  updated_at?: string | null
  updatedAt?: string | null
}

async function signInBrowser(
  page: Page,
  credentials: { email: string; password: string },
  scope: { tenantId: string; organizationId: string },
): Promise<string> {
  const response = await postForm(page.request, '/api/auth/login', credentials)
  expect(response.status(), 'Browser login should succeed').toBe(200)
  const body = await readJsonSafe<{ token?: string }>(response)
  if (!body?.token) throw new Error('[internal] Browser login did not return a session token')
  const url = new URL(response.url()).origin
  await page.context().addCookies([
    { name: 'locale', value: 'en', url, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: scope.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url, sameSite: 'Lax' },
    { name: 'om_demo_notice_ack', value: 'ack', url, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url, sameSite: 'Lax' },
  ])
  return body.token
}

async function fetchOptionSchema(
  request: APIRequestContext,
  token: string,
  schemaId: string,
): Promise<OptionSchemaRecord> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/catalog/option-schemas?page=1&pageSize=1&id=${encodeURIComponent(schemaId)}`,
    { token },
  )
  expect(response.status(), `GET option-schemas ${schemaId} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: OptionSchemaRecord[] }>(response)
  const item = body?.items?.[0]
  expect(item, `Option schema ${schemaId} should exist`).toBeTruthy()
  return item as OptionSchemaRecord
}

async function fetchProduct(
  request: APIRequestContext,
  token: string,
  productId: string,
): Promise<ProductRecord> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/catalog/products?page=1&pageSize=1&id=${encodeURIComponent(productId)}&withDeleted=false`,
    { token },
  )
  expect(response.status(), `GET product ${productId} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: ProductRecord[] }>(response)
  const item = body?.items?.[0]
  expect(item, `Product ${productId} should exist`).toBeTruthy()
  return item as ProductRecord
}

function getOptionSchemaId(product: ProductRecord): string | null {
  return product.option_schema_id ?? product.optionSchemaId ?? null
}

function getUpdatedAt(product: ProductRecord): string {
  const raw = product.updated_at ?? product.updatedAt
  expect(typeof raw === 'string' && raw.length > 0, 'Product updated_at should be present').toBe(true)
  return new Date(Date.parse(raw as string)).toISOString()
}

async function deleteOptionSchemaIfExists(
  request: APIRequestContext,
  token: string | null,
  schemaId: string | null,
): Promise<void> {
  if (!token || !schemaId) return
  await apiRequest(
    request,
    'DELETE',
    `/api/catalog/option-schemas?id=${encodeURIComponent(schemaId)}`,
    { token },
  ).catch(() => undefined)
}

test.describe('TC-SEC-016: shared option schema template isolation on product save (#13983)', () => {
  test('preserves shared template on unchanged UI save, forks copy on changed options, enforces 403 control, and edits exclusive product-owned template in place', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const credentials = {
      email: `qa-sec-13983-${stamp}@example.com`,
      password: `Test-${randomUUID()}!aA1`,
    }

    let roleId: string | null = null
    let userId: string | null = null
    let sharedSchemaId: string | null = null
    let product1Id: string | null = null
    let product2Id: string | null = null
    let product3Id: string | null = null
    let forkedSchemaId: string | null = null
    let exclusiveSchemaId: string | null = null

    try {
      // Create narrow employee role with product edit permissions ONLY (no catalog.settings.manage)
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-sec-13983-${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['catalog.products.view', 'catalog.products.manage'],
      })
      userId = await createUserFixture(request, adminToken, {
        ...credentials,
        organizationId: scope.organizationId,
        roles: [roleId],
      })

      const employeeLogin = await postForm(request, '/api/auth/login', credentials)
      expect(employeeLogin.status(), 'Narrow employee API login should succeed').toBe(200)
      const employeeToken = (await readJsonSafe<{ token?: string }>(employeeLogin))?.token ?? ''
      expect(employeeToken.length).toBeGreaterThan(0)

      // 1. Admin creates a shared option schema template and two products referencing it
      const sharedName = `Shared Apparel Template ${stamp}`
      const createSchemaRes = await apiRequest(request, 'POST', '/api/catalog/option-schemas', {
        token: adminToken,
        data: {
          name: sharedName,
          description: 'Shared template managed by catalog settings',
          schema: {
            version: 1,
            name: sharedName,
            options: [
              {
                code: 'size',
                label: 'Size',
                inputType: 'select',
                choices: [
                  { code: 's', label: 'S' },
                  { code: 'm', label: 'M' },
                ],
              },
            ],
          },
        },
      })
      expect(createSchemaRes.status(), 'Admin should create shared option schema').toBe(201)
      sharedSchemaId = (await readJsonSafe<{ id?: string }>(createSchemaRes))?.id ?? null
      expect(sharedSchemaId).toBeTruthy()
      const originalShared = await fetchOptionSchema(request, adminToken, sharedSchemaId as string)

      const description =
        'Long enough product description for shared option template security regression coverage.'
      const createP1 = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: adminToken,
        data: {
          title: `Shared Product Alpha ${stamp}`,
          sku: `QA-13983-A-${stamp}`,
          description,
          productType: 'configurable',
          isConfigurable: true,
          optionSchemaId: sharedSchemaId,
        },
      })
      expect(createP1.status(), 'Product 1 should be created').toBe(201)
      product1Id = (await readJsonSafe<{ id?: string }>(createP1))?.id ?? null
      expect(product1Id).toBeTruthy()

      const createP2 = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: adminToken,
        data: {
          title: `Shared Product Beta ${stamp}`,
          sku: `QA-13983-B-${stamp}`,
          description,
          productType: 'configurable',
          isConfigurable: true,
          optionSchemaId: sharedSchemaId,
        },
      })
      expect(createP2.status(), 'Product 2 should be created').toBe(201)
      product2Id = (await readJsonSafe<{ id?: string }>(createP2))?.id ?? null
      expect(product2Id).toBeTruthy()

      // 2. Control: narrow employee gets 403 on direct PUT /api/catalog/option-schemas
      const directPutRes = await apiRequest(request, 'PUT', '/api/catalog/option-schemas', {
        token: employeeToken,
        data: {
          id: sharedSchemaId,
          name: 'Direct Overwrite Attempt',
          schema: {
            version: 1,
            options: [{ code: 'x', label: 'X', inputType: 'select', choices: [] }],
          },
        },
      })
      expect(
        directPutRes.status(),
        'Employee without catalog.settings.manage must receive 403 from PUT /api/catalog/option-schemas',
      ).toBe(403)

      // 3. UI unchanged save: edit only title on Product 1; edit page must NOT send optionSchema
      await signInBrowser(page, credentials, scope)
      await page.goto(`/backend/catalog/products/${product1Id}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
      await expect(page.getByRole('heading', { name: 'Edit product', exact: true })).toBeVisible()
      const titleInput = page.getByPlaceholder('e.g., Summer sneaker')
      await expect(titleInput).toHaveValue(`Shared Product Alpha ${stamp}`)
      await expect(page.getByPlaceholder('e.g., Color')).toHaveValue('Size')

      const updatedTitle = `Shared Product Alpha Renamed ${stamp}`
      await titleInput.fill(updatedTitle)

      let capturedUnchangedPutBody: Record<string, unknown> | null = null
      const unchangedPutResponsePromise = page.waitForResponse((res) => {
        if (new URL(res.url()).pathname !== '/api/catalog/products') return false
        if (res.request().method() !== 'PUT') return false
        try {
          capturedUnchangedPutBody = res.request().postDataJSON() as Record<string, unknown>
        } catch {
          capturedUnchangedPutBody = null
        }
        return true
      })

      await page.getByRole('button', { name: 'Save changes', exact: true }).first().click()
      const unchangedPutResponse = await unchangedPutResponsePromise
      expect(unchangedPutResponse.status(), 'Unchanged-options UI save should succeed').toBe(200)
      expect(
        capturedUnchangedPutBody,
        'Unchanged-options UI save must omit optionSchema from PUT payload',
      ).not.toHaveProperty('optionSchema')
      expect(
        capturedUnchangedPutBody,
        'Unchanged-options UI save must not clear optionSchemaId',
      ).not.toHaveProperty('optionSchemaId')

      const product1AfterUnchanged = await fetchProduct(request, adminToken, product1Id as string)
      expect(getOptionSchemaId(product1AfterUnchanged)).toBe(sharedSchemaId)
      const sharedAfterUnchanged = await fetchOptionSchema(request, adminToken, sharedSchemaId as string)
      expect(sharedAfterUnchanged.name).toBe(originalShared.name)
      expect(sharedAfterUnchanged.code).toBe(originalShared.code)
      expect(sharedAfterUnchanged.schema?.options).toEqual(originalShared.schema?.options)

      // 4. Changed options save via API forks a product-owned copy and keeps shared template unchanged
      const forkRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token: employeeToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: getUpdatedAt(product1AfterUnchanged) },
        data: {
          id: product1Id,
          optionSchema: {
            name: `Hijack Attempt ${stamp}`,
            options: [
              {
                code: 'x',
                label: 'X',
                inputType: 'select',
                choices: [{ code: 'v1', label: 'V1' }],
              },
            ],
          },
        },
      })
      expect(forkRes.status(), 'Product update with changed optionSchema should succeed').toBe(200)

      // Shared template must remain completely unchanged and Product 2 must still use it
      const sharedAfterFork = await fetchOptionSchema(request, adminToken, sharedSchemaId as string)
      expect(sharedAfterFork.name).toBe(originalShared.name)
      expect(sharedAfterFork.code).toBe(originalShared.code)
      expect(sharedAfterFork.schema?.options).toEqual(originalShared.schema?.options)

      const product2AfterFork = await fetchProduct(request, adminToken, product2Id as string)
      expect(getOptionSchemaId(product2AfterFork)).toBe(sharedSchemaId)

      // Product 1 must now point to a forked product-owned copy
      const product1AfterFork = await fetchProduct(request, adminToken, product1Id as string)
      forkedSchemaId = getOptionSchemaId(product1AfterFork)
      expect(forkedSchemaId, 'Product 1 should be linked to a forked option schema').toBeTruthy()
      expect(forkedSchemaId).not.toBe(sharedSchemaId)

      const forkedSchema = await fetchOptionSchema(request, adminToken, forkedSchemaId as string)
      expect(forkedSchema.metadata).toMatchObject({ source: 'product' })
      expect(forkedSchema.schema?.options?.[0]?.code).toBe('x')

      // 5. Exclusively product-owned template still edits in place
      const createP3 = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: employeeToken,
        data: {
          title: `Exclusive Owned Product ${stamp}`,
          sku: `QA-13983-C-${stamp}`,
          description,
          productType: 'configurable',
          isConfigurable: true,
          optionSchema: {
            name: `Exclusive Schema ${stamp}`,
            options: [
              {
                code: 'color',
                label: 'Color',
                inputType: 'select',
                choices: [{ code: 'red', label: 'Red' }],
              },
            ],
          },
        },
      })
      expect(createP3.status(), 'Product 3 with inline optionSchema should be created').toBe(201)
      product3Id = (await readJsonSafe<{ id?: string }>(createP3))?.id ?? null
      expect(product3Id).toBeTruthy()

      const product3Initial = await fetchProduct(request, adminToken, product3Id as string)
      exclusiveSchemaId = getOptionSchemaId(product3Initial)
      expect(exclusiveSchemaId).toBeTruthy()
      const exclusiveBefore = await fetchOptionSchema(request, adminToken, exclusiveSchemaId as string)
      expect(exclusiveBefore.metadata).toMatchObject({ source: 'product' })

      const inPlaceUpdateRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token: employeeToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: getUpdatedAt(product3Initial) },
        data: {
          id: product3Id,
          optionSchema: {
            name: `Exclusive Schema Edited ${stamp}`,
            options: [
              {
                code: 'color',
                label: 'Color',
                inputType: 'select',
                choices: [
                  { code: 'red', label: 'Red' },
                  { code: 'blue', label: 'Blue' },
                ],
              },
            ],
          },
        },
      })
      expect(inPlaceUpdateRes.status(), 'In-place update on exclusive product-owned template should succeed').toBe(200)

      const product3After = await fetchProduct(request, adminToken, product3Id as string)
      expect(
        getOptionSchemaId(product3After),
        'Exclusively product-owned template should be edited in place with the same id',
      ).toBe(exclusiveSchemaId)

      const exclusiveAfter = await fetchOptionSchema(request, adminToken, exclusiveSchemaId as string)
      expect(exclusiveAfter.name).toBe(`Exclusive Schema Edited ${stamp}`)
      expect(exclusiveAfter.schema?.options?.[0]?.choices).toEqual([
        { code: 'red', label: 'Red' },
        { code: 'blue', label: 'Blue' },
      ])
    } finally {
      await deleteCatalogProductIfExists(request, adminToken, product1Id)
      await deleteCatalogProductIfExists(request, adminToken, product2Id)
      await deleteCatalogProductIfExists(request, adminToken, product3Id)
      await deleteOptionSchemaIfExists(request, adminToken, forkedSchemaId)
      await deleteOptionSchemaIfExists(request, adminToken, exclusiveSchemaId)
      await deleteOptionSchemaIfExists(request, adminToken, sharedSchemaId)
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
