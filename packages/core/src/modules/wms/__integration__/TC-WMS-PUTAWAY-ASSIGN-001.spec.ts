import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { ensureEnglishLocale } from './helpers/wmsUi'

export const integrationMeta = {
  dependsOnModules: ['wms'],
}

test('assigns a putaway task to the operator when the user directory denies access', async ({ page }) => {
  const taskId = randomUUID()
  const currentUserId = randomUUID()
  const otherUserId = randomUUID()
  const updatedAt = '2026-12-14T09:00:00.000Z'
  const tasksPath = '/api/wms/putaway-tasks'
  const assignPath = `${tasksPath}/${taskId}/assign`
  let assignedTo: string = otherUserId

  await login(page, 'superadmin')
  await ensureEnglishLocale(page)
  await page.route((url) => url.pathname === '/api/auth/feature-check', (route) => {
    const body = route.request().postDataJSON() as { features?: string[] } | null
    if (!body?.features?.includes('wms.manage_putaway')) return route.fallback()
    return route.fulfill({ json: { ok: false, granted: ['wms.manage_putaway'], userId: currentUserId } })
  })
  await page.route((url) => url.pathname === tasksPath, (route) => route.fulfill({
    json: {
      items: [{ id: taskId, status: 'open', assigned_to: assignedTo, updated_at: updatedAt, quantity: 1 }],
      total: 1,
      totalPages: 1,
    },
  }))
  const isAssignmentDirectoryRequest = (url: URL) => url.pathname === '/api/auth/users'
    && (url.searchParams.get('pageSize') === '50' || url.searchParams.get('id') === otherUserId)
  await page.route(isAssignmentDirectoryRequest, (route) => route.fulfill({
    status: 403,
    json: { error: 'Forbidden', requiredFeatures: ['auth.users.list'] },
  }))
  await page.route((url) => url.pathname === assignPath, (route) => {
    const body = route.request().postDataJSON() as { assignedTo: string }
    assignedTo = body.assignedTo
    return route.fulfill({ json: { ok: true } })
  })

  await page.goto('/backend/wms/putaway')
  const row = page.getByRole('row').filter({ hasText: otherUserId.slice(0, 8) })
  await row.getByRole('button', { name: 'Open actions' }).click()
  const directoryResponse = page.waitForResponse((response) => isAssignmentDirectoryRequest(new URL(response.url())))
  await page.getByRole('menuitem', { name: 'Assign…', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: 'Assign putaway task' })
  await expect(dialog.getByText('Me', { exact: true })).toBeVisible()
  expect((await directoryResponse).status()).toBe(403)
  await expect(dialog.getByText('Only the current user can be assigned without user-directory access.')).toBeVisible()
  await expect(dialog.getByRole('combobox')).toHaveCount(0)
  await expect(dialog).not.toContainText(otherUserId)
  await expect(page.getByText(/Access denied/)).toHaveCount(0)

  const assignment = page.waitForRequest(
    (request) => new URL(request.url()).pathname === assignPath && request.method() === 'POST',
  )
  await dialog.getByRole('button', { name: /^Assign/ }).click()
  const request = await assignment
  expect(request.postDataJSON()).toMatchObject({ assignedTo: currentUserId })
  expect(request.headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(updatedAt)
  await expect(dialog).not.toBeVisible()
  await expect(page.getByRole('row').getByText('Me', { exact: true })).toBeVisible()
  await expect(page.getByText(/Access denied/)).toHaveCount(0)
})
