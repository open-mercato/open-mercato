import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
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

const SALES_BUDGET_FEATURES = [
  'sales.*',
  'communication_channels.*',
  'configs.*',
]

type QuoteItem = { id?: string; status?: string | null; sentAt?: string | null }

async function readQuote(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  quoteId: string,
): Promise<QuoteItem | undefined> {
  const response = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId)}`, { token })
  expect(response.status()).toBe(200)
  return ((await readJsonSafe<{ items?: QuoteItem[] }>(response))?.items ?? [])[0]
}

/**
 * TC-SALES-EMAIL-002: `POST /api/sales/quotes/send` enforces `externalEmailBudget`
 * across primary and CC recipients before marking a quote sent or dispatching mail (#14952).
 */
test.describe('TC-SALES-EMAIL-002: quote send enforces external email budget', () => {
  let fixture: Awaited<ReturnType<typeof createEmailBudgetFixture>> | null = null
  let actorToken = ''
  let actorUserId = ''
  let systemChannelId: string | null = null
  let seedingAvailable = false
  let createdQuoteIds: string[] = []

  test.beforeEach(async ({ request }) => {
    test.slow()
    fixture = null
    actorToken = ''
    actorUserId = ''
    systemChannelId = null
    seedingAvailable = false
    createdQuoteIds = []

    fixture = await createEmailBudgetFixture(request)
    const actor = await fixture.createActor(fixture.organizationId, SALES_BUDGET_FEATURES)
    actorToken = actor.token
    actorUserId = actor.userId

    seedingAvailable = await isChannelSeedingAvailable(request, actorToken)
    if (seedingAvailable) {
      systemChannelId = await seedSystemEmailChannel(request, actorToken)
      await clearCapturedSystemEmails(request, actorToken)
    }

    await fixture.setDailyLimit(2)
  })

  test.afterEach(async ({ request }) => {
    if (!fixture) return
    try {
      for (const quoteId of createdQuoteIds) {
        await deleteSalesEntityIfExists(request, actorToken, '/api/sales/quotes', quoteId)
      }
      await drainIntegrationQueue('communication-channels-outbound')
      await drainIntegrationQueue('events')
      if (systemChannelId) await clearCapturedSystemEmails(request, actorToken)
    } finally {
      try {
        await deleteEmailBudgetSystemChannel(request, actorToken, systemChannelId)
      } finally {
        await fixture.cleanup()
      }
    }
  })

  test('counts primary and CC recipients against externalEmailBudget and rejects over-cap sends with 429 without mutating quote state', async ({ request }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const tenantId = fixture!.tenantId
    const primaryEmail = `qa-sales-budget-primary-${stamp}@example.test`
    const ccOne = `qa-sales-budget-cc1-${stamp}@example.test`
    const ccTwo = `qa-sales-budget-cc2-${stamp}@example.test`
    const extraEmail = `qa-sales-budget-extra-${stamp}@example.test`

    const createFirst = await apiRequest(request, 'POST', '/api/sales/quotes', {
      token: actorToken,
      data: {
        quoteNumber: `SQ-BUDGET-1-${stamp}`,
        currencyCode: 'USD',
        metadata: { customerEmail: primaryEmail },
      },
    })
    expect(createFirst.status()).toBe(201)
    const firstQuoteId = (await readJsonSafe<{ id?: string }>(createFirst))?.id
    expect(firstQuoteId).toBeTruthy()
    createdQuoteIds.push(firstQuoteId!)

    // 1. Primary + 2 CC = 3 distinct recipients > daily limit 2 -> 429, quote stays unsent, zero emails.
    const overCapSend = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
      token: actorToken,
      data: { quoteId: firstQuoteId, validForDays: 14, cc: [ccOne, ccTwo] },
    })
    expect(overCapSend.status()).toBe(429)
    expect(Number(overCapSend.headers()['retry-after'])).toBeGreaterThan(0)
    expect((await readQuote(request, actorToken, firstQuoteId!))?.status).not.toBe('sent')
    expect(await readEmailBudgetLedger(tenantId)).toEqual({ recipients: [], windows: [] })
    if (seedingAvailable) {
      const captured = await listCapturedSystemEmails(request, actorToken)
      expect(captured.some((email) => email.metadata?.to === primaryEmail || email.metadata?.to === ccOne)).toBe(false)
    }

    // 2. Primary + 1 CC = 2 distinct recipients == daily limit 2 -> 200, marks quote sent, charges budget ledger.
    const allowedSend = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
      token: actorToken,
      data: { quoteId: firstQuoteId, validForDays: 14, cc: [ccOne] },
    })
    expect(allowedSend.status()).toBe(200)
    expect((await readQuote(request, actorToken, firstQuoteId!))?.status).toBe('sent')

    const ledgerAfterAllowed = await readEmailBudgetLedger(tenantId)
    expect(ledgerAfterAllowed.recipients).toEqual(
      expect.arrayContaining([
        { recipient_hash: hashForLookup(primaryEmail, 'messages.external_recipient') },
        { recipient_hash: hashForLookup(ccOne, 'messages.external_recipient') },
      ]),
    )
    expect(ledgerAfterAllowed.recipients).toHaveLength(2)
    expect(ledgerAfterAllowed.windows).toEqual(
      expect.arrayContaining([
        { scope: 'tenant', subject_id: tenantId, count: 1 },
        { scope: 'user', subject_id: actorUserId, count: 1 },
      ]),
    )

    // 3. A second quote to a 3rd external recipient fails with 429 and stays unsent.
    const createSecond = await apiRequest(request, 'POST', '/api/sales/quotes', {
      token: actorToken,
      data: {
        quoteNumber: `SQ-BUDGET-2-${stamp}`,
        currencyCode: 'USD',
        metadata: { customerEmail: extraEmail },
      },
    })
    expect(createSecond.status()).toBe(201)
    const secondQuoteId = (await readJsonSafe<{ id?: string }>(createSecond))?.id
    expect(secondQuoteId).toBeTruthy()
    createdQuoteIds.push(secondQuoteId!)

    const blockedSecond = await apiRequest(request, 'POST', '/api/sales/quotes/send', {
      token: actorToken,
      data: { quoteId: secondQuoteId, validForDays: 14 },
    })
    expect(blockedSecond.status()).toBe(429)
    expect(Number(blockedSecond.headers()['retry-after'])).toBeGreaterThan(0)
    expect((await readQuote(request, actorToken, secondQuoteId!))?.status).not.toBe('sent')
    if (seedingAvailable) {
      const captured = await listCapturedSystemEmails(request, actorToken)
      expect(captured.some((email) => email.metadata?.to === extraEmail)).toBe(false)
    }
  })
})
