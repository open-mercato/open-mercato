import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteMessageIfExists, selectRecipientFromComposer } from './helpers'

export const integrationMeta = { dependsOnModules: ['messages', 'attachments', 'auth', 'directory'] }

test.describe('TC-MSG-11809: Messages compose informs users who cannot attach files before picking a file', () => {
  test('shows a plain-language notice and hides file upload when user has attachments.view without attachments.manage', async ({
    page,
    request,
  }) => {
    let actor: ScopedActor | null = null

    try {
      actor = await createMinimalRoleUser(request, {
        features: ['messages.view', 'messages.compose', 'attachments.view'],
        label: 'msg-11809-view-only',
      })
      await actor.openSession(page, { locale: 'pl' })
      await page.goto('/backend/messages/compose')

      const notice = page.getByTestId('messages-attachments-no-permission')
      await expect(notice).toBeVisible({ timeout: 20_000 })
      await expect(notice).toHaveText('Nie masz uprawnień do dodawania załączników.')
      await expect(notice).not.toContainText('attachments.manage')

      // File upload button and hidden file input are absent
      await expect(page.getByRole('button', { name: /Wybierz pliki|Choose files/i })).toHaveCount(0)
      await expect(page.locator('input[type="file"]')).toHaveCount(0)
    } finally {
      if (actor) await actor.cleanup()
    }
  })

  test('shows the notice without 403 errors and still sends a message when user lacks both attachments.view and attachments.manage', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let actor: ScopedActor | null = null
    let recipient: ScopedActor | null = null
    let sentMessageId: string | null = null

    try {
      actor = await createMinimalRoleUser(request, {
        features: ['messages.view', 'messages.compose', 'auth.users.list'],
        label: 'msg-11809-no-attach',
      })
      recipient = await createMinimalRoleUser(request, {
        features: ['messages.view'],
        label: 'msg-11809-recipient',
      })

      const attachmentRequests: number[] = []
      page.on('response', (response) => {
        if (new URL(response.url()).pathname === '/api/attachments') {
          attachmentRequests.push(response.status())
        }
      })

      await actor.openSession(page, { locale: 'en' })
      await page.goto('/backend/messages/compose')

      const notice = page.getByTestId('messages-attachments-no-permission')
      await expect(notice).toBeVisible({ timeout: 20_000 })
      await expect(notice).toHaveText('You do not have permission to attach files.')
      await expect(page.getByRole('button', { name: /Choose files/i })).toHaveCount(0)
      expect(attachmentRequests).toEqual([])

      const subject = `No-attach compose ${randomUUID().slice(0, 8)}`
      await selectRecipientFromComposer(page.getByRole('main'), recipient.email)
      await page.getByRole('textbox', { name: 'Subject', exact: true }).fill(subject)
      await page.getByPlaceholder('Write your message...').fill('Message sent without attachment permissions.')

      const sendResponse = page.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/messages',
      )
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      const response = await sendResponse
      expect(response.status()).toBe(201)
      const body = (await response.json()) as { id?: string }
      sentMessageId = body.id ?? null
      expect(sentMessageId).toBeTruthy()
      expect(attachmentRequests).toEqual([])
    } finally {
      if (sentMessageId) await deleteMessageIfExists(request, adminToken, sentMessageId)
      if (recipient) await recipient.cleanup()
      if (actor) await actor.cleanup()
    }
  })
})
