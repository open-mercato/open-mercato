import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { randomUUID } from 'node:crypto'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createRoleFixture, createUserFixture, setRoleAclFeatures, deleteUserIfExists, deleteRoleIfExists } from '@open-mercato/core/helpers/integration/authFixtures'

export const integrationMeta = { dependsOnModules: ['catalog', 'auth'] }

test.describe('TC-CAT-8866: Catalog price kinds read access for variant/pricing managers', () => {
  test('allows employee to read price kinds and load variant forms while keeping writes restricted', async ({ page, request }) => {
    const adminToken = await withCredentialIsolatedRequest((actor) => getAuthToken(actor, 'admin'))
    const employeeToken = await withCredentialIsolatedRequest((actor) => getAuthToken(actor, 'employee'))
    const stamp = Date.now()
    let priceKindId: string | null = null
    let productId: string | null = null
    let variantId: string | null = null
    const organizationId = getTokenContext(adminToken).organizationId
    const name = `cat-8866-no-catalog-${stamp}`
    const email = `${name}@example.com`
    const password = `Aa1!${randomUUID()}`
    const roleId = await createRoleFixture(request, adminToken, { name })
    let userId: string | null = null
    try {
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['auth.roles.list'], organizations: [organizationId] })
      userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [roleId] })
      const noCatalogToken = await withCredentialIsolatedRequest((actor) => getAuthToken(actor, email, password))
      const pkCreate = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token: adminToken,
        data: {
          code: `qa_8866_${stamp}`,
          title: `QA 8866 Price ${stamp}`,
          displayMode: 'including-tax',
        },
      })
      expect(pkCreate.status()).toBe(201)
      priceKindId = expectId((await readJsonSafe<{ id?: string }>(pkCreate))?.id, 'priceKindId')

      // Employee can read price kinds
      const empGet = await apiRequest(request, 'GET', `/api/catalog/price-kinds?pageSize=100`, {
        token: employeeToken,
      })
      expect(empGet.status()).toBe(200)
      const empBody = await readJsonSafe<{ items?: Array<{ id?: string; code?: string }> }>(empGet)
      expect(empBody?.items?.some((item) => item.id === priceKindId)).toBe(true)

      // Employee still cannot mutate price kinds
      const empPost = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token: employeeToken,
        data: {
          code: `qa_8866_forbidden_${stamp}`,
          title: 'Forbidden',
          displayMode: 'including-tax',
        },
      })
      expect(empPost.status()).toBe(403)

      // User with no catalog permissions is denied
      const deniedGet = await apiRequest(request, 'GET', '/api/catalog/price-kinds?pageSize=10', {
        token: noCatalogToken,
      })
      expect(deniedGet.status()).toBe(403)

      // Create product + variant and verify employee can open variant edit & create forms
      productId = await createProductFixture(request, adminToken, {
        title: `QA 8866 Product ${stamp}`,
        sku: `QA-8866-${stamp}`,
      })
      const variantRes = await apiRequest(request, 'POST', '/api/catalog/variants', {
        token: adminToken,
        data: {
          productId,
          name: `QA 8866 Variant ${stamp}`,
          sku: `QA-8866-V-${stamp}`,
        },
      })
      expect(variantRes.status()).toBe(201)
      const variantBody = await readJsonSafe<{ id?: string; variantId?: string }>(variantRes)
      variantId = expectId(variantBody?.id ?? variantBody?.variantId, 'variantId')

      await login(page, 'employee')
      await page.goto(`/backend/catalog/products/${encodeURIComponent(productId)}/variants/${encodeURIComponent(variantId)}`)
      await expect(page.getByText(`QA 8866 Price ${stamp}`)).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText('Loading form')).toHaveCount(0)

      await page.goto(`/backend/catalog/products/${encodeURIComponent(productId)}/variants/create`)
      await expect(page.getByText(`QA 8866 Price ${stamp}`)).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText('No price kinds configured')).toHaveCount(0)
    } finally {
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
      if (productId) await deleteCatalogProductIfExists(request, adminToken, productId)
      if (priceKindId) {
        await apiRequest(request, 'DELETE', `/api/catalog/price-kinds?id=${encodeURIComponent(priceKindId)}`, {
          token: adminToken,
        }).catch(() => {})
      }
    }
  })
})
