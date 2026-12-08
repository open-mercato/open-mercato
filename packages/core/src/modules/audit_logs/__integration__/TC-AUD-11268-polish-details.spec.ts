import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

test('shows translated user and field labels for a saved user update', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenContext(token)
  const stamp = randomUUID()
  const name = `QA 11268 ${stamp}`
  const roleId = await createRoleFixture(request, token, { name: `QA audit ${stamp}` })
  let userId: string | null = null
  try {
    userId = await createUserFixture(request, token, {
      email: `qa-${stamp}@example.test`, password: randomUUID() + 'Aa7!', organizationId,
      roles: [roleId], name: `Before ${stamp}`,
    })
    const update = await apiRequest(request, 'PUT', '/api/auth/users', {
      token, data: { id: userId, name },
    })
    expect(update.ok()).toBeTruthy()
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
    await page.goto('/backend/audit-logs')
    await page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText(`Użytkownik · ${userId}`, { exact: true })).toBeVisible()
    await expect(dialog.getByRole('cell', { name: 'Imię i nazwisko', exact: true })).toBeVisible()
    await expect(dialog.getByRole('cell').filter({ hasText: name })).toBeVisible()
  } finally {
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  }
})
