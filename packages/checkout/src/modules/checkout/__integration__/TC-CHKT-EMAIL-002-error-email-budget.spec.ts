import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import {
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  findGatewayTransactionIdForCheckout,
  readGatewayTransaction,
  sendMockGatewayWebhook,
  submitPayLink,
  waitForCheckoutStatus,
} from './helpers/fixtures'

test.describe('TC-CHKT-EMAIL-002: Pay-link payment-failure email budget', () => {
  test('caps repeated payment-failure emails per recipient independently of start emails while allowing another recipient', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const recipientLimit = Number(process.env.RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS ?? 3)
    const startRecipientLimit = Number(process.env.RATE_LIMIT_CHECKOUT_START_EMAIL_RECIPIENT_POINTS ?? 3)

    await seedSystemEmailChannel(request, token)
    await clearCapturedSystemEmails(request, token)

    const stamp = Date.now()
    const firstRecipient = `qa-checkout-error-1-${stamp}@example.test`
    const secondRecipient = `qa-checkout-error-2-${stamp}@example.test`
    const startSubject = `Payment started budget test ${stamp}`
    const errorSubject = `Payment failed budget test ${stamp}`
    let linkId: string | null = null

    try {
      const link = await createLinkFixture(request, token, createFixedTemplateInput({
        title: `QA error email budget ${stamp}`,
        status: 'active',
        gatewayProviderKey: 'mock_processing',
        sendStartEmail: true,
        startEmailSubject: startSubject,
        sendSuccessEmail: false,
        sendErrorEmail: true,
        errorEmailSubject: errorSubject,
      }))
      linkId = link.id

      const triggerFailedTransaction = async (email: string) => {
        const res = await submitPayLink(request, link.slug, {
          customerData: createCustomerData({ email }),
          acceptedLegalConsents: {},
          amount: 49.99,
        })
        expect(res.status()).toBe(201)
        const body = await readJsonSafe<{ transactionId?: string }>(res)
        expect(typeof body?.transactionId).toBe('string')
        const transactionId = body!.transactionId!

        const gatewayTransactionId = await findGatewayTransactionIdForCheckout(request, token, transactionId)
        const gatewayTransaction = await readGatewayTransaction(request, token, gatewayTransactionId)
        expect(gatewayTransaction.providerSessionId).toBeTruthy()

        const webhookRes = await sendMockGatewayWebhook(
          request,
          token,
          gatewayTransaction.providerSessionId!,
          'failed',
          49.99,
          { providerKey: 'mock_processing' },
        )
        expect(webhookRes.status()).toBe(202)
        const failedTransaction = await waitForCheckoutStatus(request, token, transactionId, 'failed', {
          attempts: 120,
          intervalMs: 250,
        })
        expect(failedTransaction.status).toBe('failed')
      }

      const attempts = recipientLimit + 2
      for (let i = 0; i < attempts; i += 1) {
        const recipientEmail = i === attempts - 1 ? ` ${firstRecipient.toUpperCase()} ` : firstRecipient
        await triggerFailedTransaction(recipientEmail)
      }

      await triggerFailedTransaction(secondRecipient)

      await drainIntegrationQueue('events')
      await drainIntegrationQueue('checkout-email')

      await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === secondRecipient && email.metadata?.subject === errorSubject,
        { description: 'second recipient payment failure email' },
      )

      const captured = await listCapturedSystemEmails(request, token)
      const firstErrorEmails = captured.filter(
        (email) => typeof email.metadata?.to === 'string'
          && email.metadata.to.toLowerCase() === firstRecipient.toLowerCase()
          && email.metadata?.subject === errorSubject,
      )
      const firstStartEmails = captured.filter(
        (email) => typeof email.metadata?.to === 'string'
          && email.metadata.to.toLowerCase() === firstRecipient.toLowerCase()
          && email.metadata?.subject === startSubject,
      )
      const secondErrorEmails = captured.filter(
        (email) => typeof email.metadata?.to === 'string'
          && email.metadata.to.toLowerCase() === secondRecipient.toLowerCase()
          && email.metadata?.subject === errorSubject,
      )

      expect(secondErrorEmails.length).toBe(1)
      if (rateLimitsEnabled) {
        expect(firstStartEmails.length).toBe(Math.min(attempts, startRecipientLimit))
        expect(firstErrorEmails.length).toBe(recipientLimit)
      } else {
        expect(firstErrorEmails.length).toBe(attempts)
      }
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
    }
  })
})
