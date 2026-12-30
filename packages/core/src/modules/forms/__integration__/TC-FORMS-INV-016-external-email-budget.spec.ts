import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import {
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
} from '@open-mercato/core/helpers/integration/formsFixtures'
import {
  createEmailBudgetFixture,
  deleteEmailBudgetSystemChannel,
  readEmailBudgetLedger,
} from '@open-mercato/core/modules/messages/__integration__/emailBudgetFixture'

export const integrationMeta = {
  dependsOnModules: ['forms', 'messages', 'configs'],
  optionalModules: ['communication_channels'],
}

const FORMS_BUDGET_FEATURES = [
  'forms.*',
  'communication_channels.*',
  'configs.*',
]

/**
 * TC-FORMS-INV-016: personal form invitations and resends enforce externalEmailBudget
 * and dispatch system emails scoped to the invitation tenant and organization (#14952).
 */
test.describe('TC-FORMS-INV-016: form invitations enforce external email budget', () => {
  let fixture: Awaited<ReturnType<typeof createEmailBudgetFixture>> | null = null
  let actorToken = ''
  let actorUserId = ''
  let systemChannelId: string | null = null
  let formId: string | null = null
  let distributionId: string | null = null
  let seedingAvailable = false

  test.beforeEach(async ({ request }) => {
    test.slow()
    fixture = null
    actorToken = ''
    actorUserId = ''
    systemChannelId = null
    formId = null
    distributionId = null
    seedingAvailable = false

    fixture = await createEmailBudgetFixture(request)
    const actor = await fixture.createActor(fixture.organizationId, FORMS_BUDGET_FEATURES)
    actorToken = actor.token
    actorUserId = actor.userId

    seedingAvailable = await isChannelSeedingAvailable(request, actorToken)
    if (seedingAvailable) {
      systemChannelId = await seedSystemEmailChannel(request, actorToken)
      await clearCapturedSystemEmails(request, actorToken)
    }

    await fixture.setDailyLimit(2)

    const published = await createPublishedFormFixture(request, actorToken, {
      name: `QA INV016 ${Date.now()}-${randomUUID().slice(0, 6)}`,
    })
    formId = published.formId
    const distribution = await createDistributionFixture(request, actorToken, formId, {
      mode: 'personal',
    })
    distributionId = distribution.id
  })

  test.afterEach(async ({ request }) => {
    if (!fixture) return
    try {
      await deleteDistributionIfExists(request, actorToken, distributionId)
      await deleteFormIfExists(request, actorToken, formId)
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

  test('rejects over-cap bulk creation with 429, records budget on allowed sends, and blocks over-limit resends', async ({ request }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const tenantId = fixture!.tenantId
    const organizationId = fixture!.organizationId

    // 1. Bulk create with 3 distinct recipients exceeds daily limit of 2 -> 429, zero invitations, zero emails.
    const overCapRecipients = [
      { email: `qa-inv016-over-1-${stamp}@example.test`, name: 'Over One' },
      { email: `qa-inv016-over-2-${stamp}@example.test`, name: 'Over Two' },
      { email: `qa-inv016-over-3-${stamp}@example.test`, name: 'Over Three' },
    ]
    const overCapRes = await apiRequest(
      request,
      'POST',
      `/api/forms/distributions/${distributionId}/invitations`,
      { token: actorToken, data: { recipients: overCapRecipients } },
    )
    expect(overCapRes.status()).toBe(429)
    expect(Number(overCapRes.headers()['retry-after'])).toBeGreaterThan(0)
    expect(await readEmailBudgetLedger(tenantId)).toEqual({ recipients: [], windows: [] })

    // 2. Bulk create within limit (2 distinct recipients) -> 201, charges daily & hourly ledger, scopes mail to tenant/org.
    const firstEmail = `qa-inv016-ok-1-${stamp}@example.test`
    const secondEmail = `qa-inv016-ok-2-${stamp}@example.test`
    const allowedRes = await apiRequest(
      request,
      'POST',
      `/api/forms/distributions/${distributionId}/invitations`,
      {
        token: actorToken,
        data: {
          recipients: [
            { email: firstEmail, name: 'Allowed One' },
            { email: secondEmail, name: 'Allowed Two' },
          ],
        },
      },
    )
    expect(allowedRes.status()).toBe(201)
    const allowedBody = (await allowedRes.json()) as { invitations: Array<{ id: string; rawToken: string | null }> }
    expect(allowedBody.invitations).toHaveLength(2)

    const ledgerAfterCreate = await readEmailBudgetLedger(tenantId)
    expect(ledgerAfterCreate.recipients).toEqual(
      expect.arrayContaining([
        { recipient_hash: hashForLookup(firstEmail, 'messages.external_recipient') },
        { recipient_hash: hashForLookup(secondEmail, 'messages.external_recipient') },
      ]),
    )
    expect(ledgerAfterCreate.recipients).toHaveLength(2)
    expect(ledgerAfterCreate.windows).toEqual(
      expect.arrayContaining([
        { scope: 'tenant', subject_id: tenantId, count: 1 },
        { scope: 'user', subject_id: actorUserId, count: 1 },
      ]),
    )

    if (seedingAvailable) {
      const captured = await waitForCapturedSystemEmail(
        request,
        actorToken,
        (email) => email.metadata?.to === firstEmail,
        { description: 'tenant-scoped form invitation email' },
      )
      expect(captured.scope.tenantId).toBe(tenantId)
      expect(captured.scope.organizationId).toBe(organizationId)
    }

    // 3. Another distinct recipient now exceeds the daily cap -> 429, no new invitation or email.
    const thirdEmail = `qa-inv016-over-after-${stamp}@example.test`
    const thirdRes = await apiRequest(
      request,
      'POST',
      `/api/forms/distributions/${distributionId}/invitations`,
      { token: actorToken, data: { recipients: [{ email: thirdEmail, name: 'Blocked Third' }] } },
    )
    expect(thirdRes.status()).toBe(429)
    expect(Number(thirdRes.headers()['retry-after'])).toBeGreaterThan(0)

    // 4. Exhaust the user hourly window (current and next UTC hour to avoid clock-boundary flakes)
    //    and verify resend returns 429 without incrementing send_count or sending mail.
    const invitationId = allowedBody.invitations[0].id
    await withClient(async (client) => {
      const nowSeconds = Math.floor(Date.now() / 1000)
      const currentWindowStart = Math.floor(nowSeconds / 3600) * 3600
      for (const windowStart of [currentWindowStart, currentWindowStart + 3600]) {
        const updated = await client.query(
          `update message_external_email_windows
           set count = 100000
           where tenant_id = $1 and scope = 'user' and subject_id = $2 and window_start = $3`,
          [tenantId, actorUserId, windowStart],
        )
        if ((updated.rowCount ?? 0) === 0) {
          await client.query(
            `insert into message_external_email_windows (id, scope, tenant_id, subject_id, window_start, count, created_at, updated_at)
             values ($1, 'user', $2, $3, $4, 100000, now(), now())`,
            [randomUUID(), tenantId, actorUserId, windowStart],
          )
        }
      }
    })

    if (seedingAvailable) {
      await clearCapturedSystemEmails(request, actorToken)
    }
    const resendBlocked = await apiRequest(
      request,
      'POST',
      `/api/forms/distributions/${distributionId}/invitations/${invitationId}/send`,
      { token: actorToken, data: {} },
    )
    expect(resendBlocked.status()).toBe(429)
    expect(Number(resendBlocked.headers()['retry-after'])).toBeGreaterThan(0)

    await withClient(async (client) => {
      const row = await client.query<{ send_count: number }>(
        `select send_count from forms_invitation where id = $1 and tenant_id = $2`,
        [invitationId, tenantId],
      )
      expect(row.rows[0]?.send_count).toBe(1)
    })

    await drainIntegrationQueue('events')
    if (seedingAvailable) {
      const capturedAfterBlocked = await listCapturedSystemEmails(request, actorToken)
      expect(capturedAfterBlocked.some((email) => email.metadata?.to === firstEmail || email.metadata?.to === thirdEmail)).toBe(false)
    }
  })
})
