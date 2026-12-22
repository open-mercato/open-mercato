import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-AUTH-10088: User password fields prevent browser autofill overwrite', () => {
  test('marks edit and create password inputs as new-password and keeps password unchanged on blank save', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenScope(token)
    const stamp = Date.now()
    const email = `qa-autofill-10088-${stamp}@example.com`
    const originalPassword = `Password!${stamp}`
    const updatedName = `QA Autofill Renamed ${stamp}`
    const roleName = `QA Autofill Role ${stamp}`
    let roleId: string | null = null
    let userId: string | null = null

    try {
      roleId = await createRoleFixture(request, token, { name: roleName })
      userId = await createUserFixture(request, token, {
        email,
        password: originalPassword,
        organizationId,
        name: `QA Autofill User ${stamp}`,
        roles: [],
      })

      await login(page, 'admin')

      await page.goto('/backend/users/create')
      const createPasswordInput = page.locator('[data-crud-field-id="password"] input').first()
      await expect(createPasswordInput).toBeVisible()
      await expect(createPasswordInput).toHaveAttribute('autocomplete', 'new-password')

      await page.goto(`/backend/users/${encodeURIComponent(userId)}/edit`)
      const editPasswordInput = page.locator('[data-crud-field-id="password"] input').first()
      await expect(editPasswordInput).toBeVisible()
      await expect(editPasswordInput).toHaveAttribute('autocomplete', 'new-password')
      await expect(editPasswordInput).toHaveValue('')

      const nameInput = page.locator('[data-crud-field-id="name"] input').first()
      await expect(nameInput).toBeVisible()
      await nameInput.fill(updatedName)

      const rolesField = page.locator('[data-crud-field-id="roles"]')
      await rolesField.getByRole('textbox').fill(roleName)
      await rolesField.getByRole('button', { name: roleName, exact: true }).click()

      const saveResponsePromise = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/auth/users',
      )
      await page.getByRole('button', { name: 'Save', exact: true }).first().click()
      const saveResponse = await saveResponsePromise
      expect(saveResponse.status(), 'saving user edit with blank password should return 200').toBe(200)
      const sentPayload = JSON.parse(saveResponse.request().postData() ?? '{}') as Record<string, unknown>
      expect('password' in sentPayload, 'blank password must be omitted from PUT /api/auth/users').toBe(false)
      await expect(page).toHaveURL(/\/backend\/users(?:\?.*)?$/)

      const verifyResponse = await apiRequest(request, 'GET', `/api/auth/users?id=${encodeURIComponent(userId)}&page=1&pageSize=1`, { token })
      expect(verifyResponse.status(), 'reading edited user should return 200').toBe(200)
      const verifyBody = await readJsonSafe<{ items?: Array<{ name?: string; roleIds?: string[] }> }>(verifyResponse)
      expect(verifyBody?.items?.[0]?.name).toBe(updatedName)
      expect(verifyBody?.items?.[0]?.roleIds ?? []).toContain(roleId)

      const userLoginStatus = await withCredentialIsolatedRequest(async (isolatedRequest) => {
        const form = new URLSearchParams()
        form.set('email', email)
        form.set('password', originalPassword)
        const loginResponse = await isolatedRequest.post('/api/auth/login', {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          data: form.toString(),
        })
        return loginResponse.status()
      })
      expect(userLoginStatus, 'edited user must still be able to sign in with the original password').toBe(200)
    } finally {
      await deleteUserIfExists(request, token, userId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })
})
