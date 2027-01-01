import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  composeMessageWithToken,
  deleteMessageIfExists,
  getRoleTokens,
  messageRowBySubject,
  searchMessages,
  selectMessageFolder,
  selectRecipientFromComposer,
} from './helpers'
import { isSchedulingAvailable, scheduledAtInMinutes } from './scheduledSendFixtures'

const EMPLOYEE_EMAIL = 'employee@acme.com'

/**
 * TC-MSG-15023: Editing a saved draft or a scheduled message shows the recipient's email address
 * instead of the recipient's technical UUID in the "To" field without requiring user search first.
 */
test.describe('TC-MSG-15023: Draft and scheduled message edit recipient label', () => {
  test('reopening a saved draft for edit immediately shows the recipient email instead of UUID', async ({ page, request }) => {
    const { adminToken, employeeUserId } = await getRoleTokens(request)
    let draftId: string | null = null
    const subject = `QA TC-MSG-15023 draft ${Date.now()}`

    try {
      await login(page, 'admin')
      await page.goto('/backend/messages/compose')

      await selectRecipientFromComposer(page, EMPLOYEE_EMAIL)
      await page.locator('#messages-compose-subject').fill(subject)
      await page.getByPlaceholder('Write your message...').fill('Draft body for #15023')

      const saveResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          /\/api\/messages(?:\?|$)/.test(response.url()) &&
          response.ok(),
        { timeout: 10_000 },
      )
      await page.getByRole('button', { name: /save draft/i }).click()
      const saveResponse = await saveResponsePromise
      const saveBody = (await saveResponse.json()) as { id?: unknown }
      draftId = typeof saveBody.id === 'string' ? saveBody.id : null
      expect(draftId).toBeTruthy()

      await expect(page).toHaveURL(/\/backend\/messages(?:\?|$)/, { timeout: 10_000 })
      await selectMessageFolder(page, 'Drafts')
      await searchMessages(page, subject)

      const row = messageRowBySubject(page, subject)
      await expect(row).toBeVisible({ timeout: 10_000 })
      await row.click()
      await expect(page).toHaveURL(new RegExp(`/backend/messages/${draftId}`), { timeout: 10_000 })

      // Open the message actions menu ("...") and click "Edit".
      await page.getByRole('button', { name: /^Actions$/i }).first().click()
      await page.getByRole('menuitem', { name: /^Edit$/i }).click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      await expect(dialog.getByText(EMPLOYEE_EMAIL, { exact: true })).toBeVisible({ timeout: 10_000 })
      await expect(dialog.getByText(employeeUserId)).toHaveCount(0)
    } finally {
      await deleteMessageIfExists(request, adminToken, draftId)
    }
  })

  test('reopening a scheduled message for edit immediately shows the recipient email instead of UUID', async ({ page, request }) => {
    const { adminToken, employeeUserId } = await getRoleTokens(request)
    test.skip(!(await isSchedulingAvailable(request, adminToken)), 'Scheduled sending is unavailable in this environment')

    let scheduledId: string | null = null
    const subject = `QA TC-MSG-15023 scheduled ${Date.now()}`

    try {
      scheduledId = await composeMessageWithToken(request, adminToken, {
        visibility: 'internal',
        recipients: [{ userId: employeeUserId, type: 'to' }],
        subject,
        body: 'Scheduled message body for #15023',
        scheduledAt: scheduledAtInMinutes(30),
      })

      // Verify the message detail API itself includes the decrypted recipient email.
      const detailResponse = await apiRequest(request, 'GET', `/api/messages/${scheduledId}?skipMarkRead=1`, {
        token: adminToken,
      })
      expect(detailResponse.ok()).toBeTruthy()
      const detailBody = (await detailResponse.json()) as {
        recipients?: Array<{ userId: string; email?: string | null; name?: string | null }>
      }
      expect(detailBody.recipients).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: employeeUserId,
            email: EMPLOYEE_EMAIL,
          }),
        ]),
      )

      await login(page, 'admin')
      await page.goto(`/backend/messages?folder=scheduled`)
      await searchMessages(page, subject)

      const row = messageRowBySubject(page, subject)
      await expect(row).toBeVisible({ timeout: 10_000 })
      await row.click()
      await expect(page).toHaveURL(new RegExp(`/backend/messages/${scheduledId}`), { timeout: 10_000 })

      // Click the "Edit" button in the scheduled alert banner.
      await page.getByRole('button', { name: /^Edit$/i }).first().click()

      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 10_000 })
      await expect(dialog.getByText(EMPLOYEE_EMAIL, { exact: true })).toBeVisible({ timeout: 10_000 })
      await expect(dialog.getByText(employeeUserId)).toHaveCount(0)
    } finally {
      await deleteMessageIfExists(request, adminToken, scheduledId)
    }
  })
})
