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
import {
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  listInvitations,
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

const FORMS_BUDGET_FEATURES = ['forms.*', 'messages.*', 'configs.*']

/**
 * TC-FORMS-SEC-14952: form invitation create and resend enforce the shared
 * externalEmailBudget service across daily unique recipients and hourly windows,
 * and deliver invitation emails using the invitation's tenant/organization scope.
 */
test.describe('TC-FORMS-SEC-14952: form invitation external email budget', () => {
  test('enforces daily recipient cap on bulk create, hourly limit on resend, and tenant scope on sendEmail', async ({ request }) => {
    test.slow()
    const fixture = await createEmailBudgetFixture(request)
    let actorToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null
    let systemChannelId: string | null = null

    try {
      const actor = await fixture.createActor(fixture.organizationId, FORMS_BUDGET_FEATURES)
      actorToken = actor.token
      await fixture.setDailyLimit(2)

      const seedingAvailable = await isChannelSeedingAvailable(request, fixture.token)
      if (seedingAvailable) {
        systemChannelId = await seedSystemEmailChannel(request, fixture.token)
        await clearCapturedSystemEmails(request, fixture.token)
      }

      const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
      const recipientA = `qa-14952-a-${stamp}@example.test`
      const recipientB = `qa-14952-b-${stamp}@example.test`
      const recipientC = `qa-14952-c-${stamp}@example.test`

      const published = await createPublishedFormFixture(request, actor.token, {
        name: `QA SEC 14952 ${stamp}`,
      })
      formId = published.formId
      const distribution = await createDistributionFixture(request, actor.token, formId, {
        mode: 'personal',
      })
      distributionId = distribution.id

      // 1. Bulk batch exceeding daily limit (3 > 2) is rejected with 429; no rows created, no emails sent, ledger untouched.
      const overCap = await apiRequest(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations`,
        {
          token: actor.token,
          data: {
            recipients: [
              { email: recipientA, name: 'Recipient A' },
              { email: recipientB, name: 'Recipient B' },
              { email: recipientC, name: 'Recipient C' },
            ],
          },
        },
      )
      expect(overCap.status(), 'over-budget bulk invitation create must return 429').toBe(429)
      expect(Number(overCap.headers()['retry-after'])).toBeGreaterThan(0)
      expect((await listInvitations(request, actor.token, distributionId))?.total).toBe(0)
      expect(await readEmailBudgetLedger(fixture.tenantId)).toEqual({ recipients: [], windows: [] })
      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, fixture.token)
        expect(captured.filter((entry) => [recipientA, recipientB, recipientC].includes(String(entry.metadata?.to ?? '')))).toHaveLength(0)
      }

      // 2. Batch within daily limit (2 <= 2) succeeds, records both recipients in the shared ledger, and mails with tenant/org scope.
      const withinCap = await apiRequest(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations`,
        {
          token: actor.token,
          data: {
            recipients: [
              { email: recipientA, name: 'Recipient A' },
              { email: recipientB, name: 'Recipient B' },
            ],
          },
        },
      )
      expect(withinCap.status()).toBe(201)
      const createdBody = (await withinCap.json()) as { invitations: Array<{ id: string }> }
      expect(createdBody.invitations).toHaveLength(2)

      const ledgerAfterCreate = await readEmailBudgetLedger(fixture.tenantId)
      expect(ledgerAfterCreate.recipients).toHaveLength(2)
      expect(ledgerAfterCreate.windows.map((row) => ({ scope: row.scope, count: row.count }))).toEqual([
        { scope: 'tenant', count: 1 },
        { scope: 'user', count: 1 },
      ])

      if (seedingAvailable) {
        const capturedEmail = await waitForCapturedSystemEmail(
          request,
          fixture.token,
          (entry) => entry.metadata?.to === recipientA,
          { description: 'tenant-scoped form invitation email' },
        )
        expect(capturedEmail.scope.tenantId).toBe(fixture.tenantId)
        expect(capturedEmail.scope.organizationId).toBe(fixture.organizationId)
      }

      // 3. A 3rd distinct recipient is rejected with 429 now that daily cap (2) is exhausted.
      const thirdRecipient = await apiRequest(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations`,
        {
          token: actor.token,
          data: {
            recipients: [{ email: recipientC, name: 'Recipient C' }],
          },
        },
      )
      expect(thirdRecipient.status()).toBe(429)
      expect(Number(thirdRecipient.headers()['retry-after'])).toBeGreaterThan(0)

      // 4. Resend to an existing recipient charges the hourly window; once user hourly window reaches 20, resend returns 429.
      const firstInvitationId = createdBody.invitations[0].id
      const resendOk = await apiRequest(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations/${firstInvitationId}/send`,
        { token: actor.token, data: {} },
      )
      expect(resendOk.status()).toBe(200)
      const ledgerAfterResend = await readEmailBudgetLedger(fixture.tenantId)
      expect(ledgerAfterResend.windows.map((row) => ({ scope: row.scope, count: row.count }))).toEqual([
        { scope: 'tenant', count: 2 },
        { scope: 'user', count: 2 },
      ])

      // Exhaust the user's current hourly window (default 20 points) and confirm resend is rejected with 429.
      await withClient(async (client) => {
        await client.query(
          `update message_external_email_windows
           set count = 20
           where tenant_id = $1 and scope = 'user' and subject_id = $2`,
          [fixture.tenantId, actor.userId],
        )
      })
      const listedBeforeBlockedResend = await listInvitations(request, actor.token, distributionId)
      const sendCountBefore = listedBeforeBlockedResend?.items.find((item) => item.id === firstInvitationId)?.sendCount

      const resendBlocked = await apiRequest(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations/${firstInvitationId}/send`,
        { token: actor.token, data: {} },
      )
      expect(resendBlocked.status()).toBe(429)
      expect(Number(resendBlocked.headers()['retry-after'])).toBeGreaterThan(0)

      const listedAfterBlockedResend = await listInvitations(request, actor.token, distributionId)
      const sendCountAfter = listedAfterBlockedResend?.items.find((item) => item.id === firstInvitationId)?.sendCount
      expect(sendCountAfter, 'blocked resend must not increment sendCount').toBe(sendCountBefore)
    } finally {
      await deleteDistributionIfExists(request, actorToken, distributionId).catch(() => undefined)
      await deleteFormIfExists(request, actorToken, formId).catch(() => undefined)
      await deleteEmailBudgetSystemChannel(request, fixture.token, systemChannelId).catch(() => undefined)
      await fixture.cleanup()
    }
  })
})
