import { expect, test, type APIRequestContext } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import {
  createCustomerRoleFixture,
  deleteCustomerRoleFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = {
  dependsOnModules: ['customer_accounts'],
}

const ROLES_API = '/api/customer_accounts/admin/roles'
const FIXTURE_DESCRIPTION = 'Integration fixture role'
const VERSION_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const roleSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  updatedAt: z.string(),
}).passthrough()

async function readRole(request: APIRequestContext, token: string, roleId: string) {
  const response = await apiRequest(request, 'GET', `${ROLES_API}/${roleId}`, { token })
  expect(response.status()).toBe(200)
  return roleSchema.parse(await readJsonSafe(response))
}

test.describe('TC-CACC-ROLE-DESC-001: clearing a portal role description', () => {
  test('PUT with description null clears the stored description', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    let roleId: string | null = null
    try {
      const role = await createCustomerRoleFixture(request, token)
      roleId = role.id
      const before = await readRole(request, token, roleId)
      expect(before.description).toBe(FIXTURE_DESCRIPTION)

      const cleared = await apiRequest(request, 'PUT', `${ROLES_API}/${roleId}`, {
        token,
        headers: { [VERSION_HEADER]: before.updatedAt },
        data: { name: role.name, description: null },
      })
      expect(cleared.status()).toBe(200)

      const after = await readRole(request, token, roleId)
      expect(after.description).toBeNull()
      expect(after.name).toBe(role.name)
    } finally {
      await deleteCustomerRoleFixture(request, token, roleId)
    }
  })

  test('emptying the description on the edit page saves and clears it', async ({ page }) => {
    const token = await getAuthToken(page.request, 'admin')
    let roleId: string | null = null
    try {
      roleId = (await createCustomerRoleFixture(page.request, token)).id

      await login(page, 'admin')
      await page.goto(`/backend/customer_accounts/roles/${roleId}`)

      const descriptionInput = page.getByRole('textbox', { name: 'Description', exact: true })
      await expect(descriptionInput).toHaveValue(FIXTURE_DESCRIPTION, { timeout: 15_000 })
      await fillControlledInput(descriptionInput, '')

      const save = page.waitForResponse((response) => (
        response.url().includes(`${ROLES_API}/${roleId}`)
        && !response.url().includes('/acl')
        && response.request().method() === 'PUT'
      ), { timeout: 15_000 })
      await Promise.all([save, page.getByRole('button', { name: 'Save' }).first().click()])
      expect((await save).status()).toBe(200)
      await page.waitForURL(/\/backend\/customer_accounts\/roles$/, { timeout: 15_000 })

      const after = await readRole(page.request, token, roleId)
      expect(after.description).toBeNull()
    } finally {
      await deleteCustomerRoleFixture(page.request, token, roleId)
    }
  })
})
