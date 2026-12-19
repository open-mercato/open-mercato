import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createNotificationFixture,
  dismissNotificationIfExists,
} from '@open-mercato/core/helpers/integration/notificationsFixtures'

type RestoreResponse = {
  ok?: boolean
  status?: string
  actionTaken?: string | null
  readAt?: string | null
  actionedAt?: string | null
}

test.describe('TC-NOTIF-7556: Undo dismiss after in-flight action keeps notification actioned', () => {
  test('restore API returns authoritative actioned state and bell UI does not restore action buttons on Undo', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const stamp = Date.now()
    const apiNotifTitle = `QA7556 API Restore ${stamp}`
    const uiNotifTitle = `QA7556 UI Race ${stamp}`
    let apiNotifId: string | null = null
    let uiNotifId: string | null = null

    try {
      // 1. API contract: restore of a dismissed, actioned notification returns status=actioned + actionTaken.
      apiNotifId = await createNotificationFixture(request, token, {
        type: `qa.notifications.7556.api.${stamp}`,
        title: apiNotifTitle,
        recipientUserId: scope.userId,
        sourceEntityId: randomUUID(),
        actions: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      })

      const actionRes = await apiRequest(
        request,
        'POST',
        `/api/notifications/${encodeURIComponent(apiNotifId)}/action`,
        { token, data: { actionId: 'approve', payload: {} } },
      )
      expect(actionRes.status()).toBe(200)

      const dismissRes = await apiRequest(
        request,
        'PUT',
        `/api/notifications/${encodeURIComponent(apiNotifId)}/dismiss`,
        { token },
      )
      expect(dismissRes.status()).toBe(200)

      const restoreRes = await apiRequest(
        request,
        'PUT',
        `/api/notifications/${encodeURIComponent(apiNotifId)}/restore`,
        { token, data: { status: 'unread' } },
      )
      expect(restoreRes.status()).toBe(200)
      const restoreBody = await readJsonSafe<RestoreResponse>(restoreRes)
      expect(restoreBody?.ok).toBe(true)
      expect(restoreBody?.status).toBe('actioned')
      expect(restoreBody?.actionTaken).toBe('approve')
      expect(restoreBody?.actionedAt).toBeTruthy()

      // 2. Browser UI race: dismiss while the action request is in flight, then click Undo.
      uiNotifId = await createNotificationFixture(request, token, {
        type: `qa.notifications.7556.ui.${stamp}`,
        title: uiNotifTitle,
        recipientUserId: scope.userId,
        sourceEntityId: randomUUID(),
        actions: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      })

      let releaseAction!: () => void
      const actionGate = new Promise<void>((resolve) => {
        releaseAction = resolve
      })
      let actionIntercepted!: () => void
      const actionStarted = new Promise<void>((resolve) => {
        actionIntercepted = resolve
      })

      await page.route(`**/api/notifications/${uiNotifId}/action`, async (route) => {
        actionIntercepted()
        await actionGate
        await route.continue()
      })

      await login(page, 'admin')
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })

      const bellButton = page.locator('button[aria-label*="notification" i], button[aria-label*="powiadom" i]').first()
      await expect(bellButton).toBeVisible({ timeout: 15_000 })
      await bellButton.click()

      const notifHeading = page.getByText(uiNotifTitle, { exact: true }).first()
      await expect(notifHeading).toBeVisible({ timeout: 15_000 })
      const notifCard = notifHeading.locator('xpath=ancestor::div[.//button][1]')

      const approveButton = notifCard.getByRole('button', { name: /approve/i })
      const dismissButton = notifCard.getByRole('button', { name: /dismiss|odrzuć|ukryj/i }).first()
      await expect(approveButton).toBeVisible()
      await expect(dismissButton).toBeVisible()

      // Start action (held in flight), then immediately dismiss while action is running.
      await approveButton.click()
      await actionStarted
      await dismissButton.click()

      // Wait for the undo banner, let the action complete on the server, then click Undo.
      const undoButton = page.getByRole('button', { name: /undo|cofnij/i }).first()
      await expect(undoButton).toBeVisible({ timeout: 10_000 })
      releaseAction()
      await page.waitForResponse(
        (res) => res.url().includes(`/api/notifications/${uiNotifId}/action`) && res.status() === 200,
      )

      const restoreResponsePromise = page.waitForResponse(
        (res) => res.url().includes(`/api/notifications/${uiNotifId}/restore`) && res.status() === 200,
      )
      await undoButton.click()
      const uiRestoreRes = await restoreResponsePromise
      const uiRestoreBody = (await uiRestoreRes.json()) as RestoreResponse
      expect(uiRestoreBody.status).toBe('actioned')

      // Notification returns in the panel WITHOUT Approve/Reject buttons.
      const restoredHeading = page.getByText(uiNotifTitle, { exact: true }).first()
      await expect(restoredHeading).toBeVisible({ timeout: 10_000 })
      const restoredCard = restoredHeading.locator('xpath=ancestor::div[contains(@class, "border") or contains(@class, "rounded")][1]')
      await expect(restoredCard.getByRole('button', { name: /approve/i })).toHaveCount(0)
      await expect(restoredCard.getByRole('button', { name: /reject/i })).toHaveCount(0)
    } finally {
      await dismissNotificationIfExists(request, token, apiNotifId)
      await dismissNotificationIfExists(request, token, uiNotifId)
    }
  })
})
