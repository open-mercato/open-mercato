import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteChannelIfExists, isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { deleteMessageIfExists } from './helpers'
import { drainDeliveryUntil, readMessageParticipants, sendThroughSeededMailbox } from './deliveryFixtures'
import { useRaisedExternalEmailBudget } from './scheduledSendFixtures'

async function dismissEnterpriseGdprNoticeIfVisible(page: Page) {
  const gdprRegion = page.getByRole('region', { name: /RODO|GDPR/i }).first()
  if (await gdprRegion.isVisible().catch(() => false)) {
    const dismissButton = gdprRegion.getByRole('button', { name: /Rozumiem|Got it|Dismiss|Zamknij|Close/i }).first()
    if (await dismissButton.isVisible().catch(() => false)) {
      await dismissButton.click().catch(() => undefined)
      await expect(gdprRegion).toBeHidden().catch(() => undefined)
    }
  }
}

/**
 * TC-MSG-12085: Failed delivery alerts and resend confirmation dialogs use proper
 * Polish plural forms (1 adres / 2 adresy / 5 adresów), and resending to failed
 * recipients records and renders a Polish actionLabel in x-om-operation and the
 * last-operation bar.
 */
test.describe('TC-MSG-12085: messages resend Polish i18n and plural forms', () => {
  useRaisedExternalEmailBudget()

  test('renders Polish one/few/many failed-address plurals and localized resend last-operation bar', async ({
    page,
    request,
    baseURL,
  }) => {
    const marker = randomUUID().slice(0, 8)
    const stamp = Date.now()
    const resolvedBaseUrl = baseURL || process.env.BASE_URL || 'http://localhost:3000'
    let token: string | null = null
    const createdMessageIds: string[] = []
    const createdChannelIds: string[] = []

    try {
      token = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, token)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

      const sendFailedBatch = async (offset: number, count: number) => {
        const recipients = Array.from(
          { length: count },
          (_, index) => `qa-12085-${marker}-${count}-${index + 1}+reject@example.com`,
        )
        const sent = await sendThroughSeededMailbox(request, token as string, {
          stamp: stamp + offset,
          to: recipients,
          subject: `QA TC-MSG-12085 ${marker} (${count})`,
        })
        createdChannelIds.push(sent.channelId)
        createdMessageIds.push(sent.messageId)
        return { ...sent, expectedCount: count }
      }

      const [oneFailed, twoFailed, fiveFailed] = [
        await sendFailedBatch(1, 1),
        await sendFailedBatch(2, 2),
        await sendFailedBatch(3, 5),
      ]
      const allBatches = [oneFailed, twoFailed, fiveFailed]

      await drainDeliveryUntil(async () => {
        const settled = await Promise.all(
          allBatches.map(async (batch) => {
            const participants = await readMessageParticipants(request, token as string, batch.messageId)
            return (
              participants.length === batch.expectedCount
              && participants.every((participant) => participant.deliveryStatus === 'failed')
            )
          }),
        )
        return settled.every(Boolean)
      }, 'all failed recipient batches (1, 2, 5) to settle')

      await setAuthSessionCookies(page, token, { baseUrl: resolvedBaseUrl, locale: 'pl' })
      await page.context().addCookies([
        { name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: 'ack', url: resolvedBaseUrl, sameSite: 'Lax' },
      ])

      const localeResponse = await page.request.post('/api/auth/locale', { data: { locale: 'pl' } })
      test.skip(localeResponse.status() === 409, 'Locale switching is disabled by OM_FORCE_LOCALE.')
      expect(localeResponse.ok()).toBe(true)

      await page.goto(`/backend/messages/${encodeURIComponent(oneFailed.messageId)}`, { waitUntil: 'domcontentloaded' })
      if (page.url().includes('/login')) {
        await login(page, 'admin')
        await page.context().addCookies([{ name: 'locale', value: 'pl', url: resolvedBaseUrl }])
        await page.goto(`/backend/messages/${encodeURIComponent(oneFailed.messageId)}`, { waitUntil: 'domcontentloaded' })
      }
      await dismissEnterpriseGdprNoticeIfVisible(page)

      // 1) Singular (1 adres): alert + confirm dialog + resend + Polish server actionLabel & last-operation bar
      await expect(page.getByText('Nie dostarczono na 1 adres', { exact: true })).toBeVisible()
      await expect(page.getByText('Nie dostarczono na 1 adresów', { exact: true })).toHaveCount(0)

      await page.getByRole('button', { name: 'Wyślij ponownie do nieudanych', exact: true }).click()
      const oneDialog = page.locator('dialog[open]')
      await expect(oneDialog).toContainText('Wysłać ponownie na 1 adres?')
      await expect(oneDialog).not.toContainText('Wysłać ponownie na 1 adresów?')

      const resendResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST'
          && new URL(response.url()).pathname === `/api/messages/${oneFailed.messageId}/resend-failed`,
      )
      await oneDialog.getByRole('button', { name: 'Wyślij ponownie do nieudanych', exact: true }).click()
      const resendResponse = await resendResponsePromise
      expect(resendResponse.status()).toBe(201)

      const resentBody = await readJsonSafe<{ id?: string }>(await resendResponse.text(), null)
      expect(resentBody?.id, 'resend-failed response returns created message id').toBeTruthy()
      createdMessageIds.push(resentBody!.id as string)

      const operationHeader = resendResponse.headers()['x-om-operation']
      expect(operationHeader, 'resend-failed response includes x-om-operation header').toBeTruthy()
      const operationMetadata = deserializeOperationMetadata(operationHeader)
      expect(operationMetadata?.commandId).toBe('messages.messages.resend_failed')
      expect(operationMetadata?.actionLabel).toBe('Wyślij ponownie wiadomość do nieudanych odbiorców')

      const lastOperationBanner = page.locator('[role="status"]').filter({
        hasText: 'Wyślij ponownie wiadomość do nieudanych odbiorców',
      })
      await expect(lastOperationBanner).toBeVisible()
      await expect(page.getByText('Resend message to failed recipients')).toHaveCount(0)

      // 2) Few (2 adresy): alert + confirm dialog
      await page.goto(`/backend/messages/${encodeURIComponent(twoFailed.messageId)}`, { waitUntil: 'domcontentloaded' })
      await dismissEnterpriseGdprNoticeIfVisible(page)
      await expect(page.getByText('Nie dostarczono na 2 adresy', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Wyślij ponownie do nieudanych', exact: true }).click()
      const twoDialog = page.locator('dialog[open]')
      await expect(twoDialog).toContainText('Wysłać ponownie na 2 adresy?')
      await twoDialog.getByRole('button', { name: 'Anuluj', exact: true }).click()
      await expect(twoDialog).toBeHidden()

      // 3) Many (5 adresów): alert + confirm dialog
      await page.goto(`/backend/messages/${encodeURIComponent(fiveFailed.messageId)}`, { waitUntil: 'domcontentloaded' })
      await dismissEnterpriseGdprNoticeIfVisible(page)
      await expect(page.getByText('Nie dostarczono na 5 adresów', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Wyślij ponownie do nieudanych', exact: true }).click()
      const fiveDialog = page.locator('dialog[open]')
      await expect(fiveDialog).toContainText('Wysłać ponownie na 5 adresów?')
      await fiveDialog.getByRole('button', { name: 'Anuluj', exact: true }).click()
      await expect(fiveDialog).toBeHidden()
    } finally {
      for (const id of createdMessageIds) {
        await deleteMessageIfExists(request, token, id)
      }
      for (const channelId of createdChannelIds) {
        await deleteChannelIfExists(request, token, channelId)
      }
    }
  })
})
