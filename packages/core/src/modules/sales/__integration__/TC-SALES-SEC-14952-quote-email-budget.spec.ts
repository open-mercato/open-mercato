import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createEmailBudgetFixture,
  deleteEmailBudgetSystemChannel,
  readEmailBudgetLedger,
} from '@open-mercato/core/modules/messages/__integration__/emailBudgetFixture'

export const integrationMeta = {
  dependsOnModules: ['sales', 'messages', 'configs'],
  optionalModules: ['communication_channels'],
}

const SALES_BUDGET_FEATURES = ['sales.*', 'customers.*', 'messages.*', 'configs.*']

type QuoteListItem = { id?: string; status?: string | null; sentAt?: string | null }

async function readQuote(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  quoteId: string,
): Promise<QuoteListItem | undefined> {
  const response = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`, { token })
  expect(response.status()).toBe(200)
  return ((await readJsonSafe<{ items?: QuoteListItem[] }>(response))?.items ?? [])[0]
}

/**
 * TC-SALES-SEC-14952: POST /api/sales/quotes/send enforces the shared
 * externalEmailBudget service across primary + CC recipients and resends.
 */
test.describe('TC-SALES-SEC-14952: sales quote send external email budget', () => {
  test('counts primary and CC recipients against daily cap and enforces hourly limit on resends', async ({ request }) => {
    test.slow()
    const fixture = await createEmailBudgetFixture(request)
    let quoteId: string | null = null
    let actorToken: string | null = null
    let systemChannelId: string | null = null

    try {
      const actor = await fixture.createActor(fixture.organizationId, SALES_BUDGET_FEATURES)
      actorToken = actor.token
      await fixture.setDailyLimit(2)

      const seedingAvailable = await isChannelSeedingAvailable(request, fixture.token)
      if (seedingAvailable) {
        systemChannelId = await seedSystemEmailChannel(request, fixture.token)
        await clearCapturedSystemEmails(request, fixture.token)
      }

      const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
      const primaryEmail = `qa-14952-quote-main-${stamp}@example.test`
      const ccOne = `qa-14952-quote-cc1-${stamp}@example.test`
      const ccTwo = `qa-14952-quote-cc2-${stamp}@example.test`

      const createRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token: actor.token,
        data: {
          currencyCode: 'USD',
          metadata: { customerEmail: primaryEmail },
        },
      })
      expect(createRes.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
      expect(typeof quoteId).toBe('string')

      // 1. Primary + 2 CC = 3 recipients > daily cap (2) -> 429, quote remains unsent, no emails sent, budget ledger untouched.
      const overCap = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token: actor.token,
        data: { quoteId, validForDays: 14, cc: [ccOne, ccTwo] },
      })
      expect(overCap.status(), 'quote send exceeding daily recipient cap must return 429').toBe(429)
      expect(Number(overCap.headers()['retry-after'])).toBeGreaterThan(0)
      expect((await readQuote(request, actor.token, quoteId as string))?.status).not.toBe('sent')
      expect(await readEmailBudgetLedger(fixture.tenantId)).toEqual({ recipients: [], windows: [] })
      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, fixture.token)
        expect(captured.filter((entry) => [primaryEmail, ccOne, ccTwo].includes(String(entry.metadata?.to ?? '')))).toHaveLength(0)
      }

      // 2. Primary + 1 CC = 2 recipients <= daily cap (2) -> 200, quote marked sent, both recipients recorded in ledger.
      const withinCap = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token: actor.token,
        data: { quoteId, validForDays: 14, cc: [ccOne] },
      })
      expect(withinCap.status(), `unexpected send response: ${JSON.stringify(await readJsonSafe(withinCap))}`).toBe(200)
      expect((await readQuote(request, actor.token, quoteId as string))?.status).toBe('sent')

      const ledgerAfterSend = await readEmailBudgetLedger(fixture.tenantId)
      expect(ledgerAfterSend.recipients).toHaveLength(2)
      expect(ledgerAfterSend.windows.map((row) => ({ scope: row.scope, count: row.count }))).toEqual([
        { scope: 'tenant', count: 1 },
        { scope: 'user', count: 1 },
      ])

      if (seedingAvailable) {
        await waitForCapturedSystemEmail(
          request,
          fixture.token,
          (entry) => entry.metadata?.to === primaryEmail,
          { description: 'sales quote email to primary recipient' },
        )
        await waitForCapturedSystemEmail(
          request,
          fixture.token,
          (entry) => entry.metadata?.to === ccOne,
          { description: 'sales quote copy to CC recipient' },
        )
      }

      // 3. Adding a new 3rd distinct CC address now exceeds the daily cap (2) -> 429 and sends no email to ccTwo.
      const thirdRecipient = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token: actor.token,
        data: { quoteId, validForDays: 14, cc: [ccTwo] },
      })
      expect(thirdRecipient.status()).toBe(429)
      expect(Number(thirdRecipient.headers()['retry-after'])).toBeGreaterThan(0)
      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, fixture.token)
        expect(captured.filter((entry) => entry.metadata?.to === ccTwo)).toHaveLength(0)
      }

      // 4. Exhausting the user hourly window blocks resending even to the already-counted primary address -> 429.
      await withClient(async (client) => {
        await client.query(
          `update message_external_email_windows
           set count = 20
           where tenant_id = $1 and scope = 'user' and subject_id = $2`,
          [fixture.tenantId, actor.userId],
        )
      })
      const hourlyBlocked = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
        token: actor.token,
        data: { quoteId, validForDays: 14 },
      })
      expect(hourlyBlocked.status()).toBe(429)
      expect(Number(hourlyBlocked.headers()['retry-after'])).toBeGreaterThan(0)
    } finally {
      await deleteSalesEntityIfExists(request, actorToken, '/api/sales/quotes', quoteId).catch(() => undefined)
      await deleteEmailBudgetSystemChannel(request, fixture.token, systemChannelId).catch(() => undefined)
      await fixture.cleanup()
    }
  })
})
