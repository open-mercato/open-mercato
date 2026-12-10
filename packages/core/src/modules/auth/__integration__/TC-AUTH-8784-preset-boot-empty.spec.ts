import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'search'],
  requiredEnvVars: ['OM_PRESET_BOOT'],
}

test('the Empty preset can provision a user and open global search', async ({ page, request }) => {
  test.skip(process.env.OM_PRESET_BOOT !== 'empty', 'Covers the Empty starter preset')
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenScope(token)
  const stamp = randomUUID().slice(0, 8)
  const email = `qa-empty-${stamp}@example.invalid`
  let roleId: string | null = null
  let userId: string | null = null

  try {
    roleId = await createRoleFixture(request, token, { name: `qa-empty-${stamp}`, tenantId })
    userId = await createUserFixture(request, token, {
      email,
      password: `Preset-TestOnly-${stamp}!`,
      organizationId,
      roles: [roleId],
    })
    const users = await apiRequest(request, 'GET', `/api/auth/users?id=${userId}`, { token })
    expect(users.status()).toBe(200)
    expect(await users.json()).toMatchObject({ items: [expect.objectContaining({ id: userId, email, roleIds: [roleId] })] })

    await login(page, 'superadmin')
    await expect(page.getByRole('button', { name: 'Open global search' })).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.getByRole('combobox', { name: 'Search', exact: true })).toBeFocused()
  } finally {
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  }
})
