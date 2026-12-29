import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import {
  MAILBOX_OWNER_FEATURES,
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  bootstrapSummaryRuntimeBeforeAll,
  countSummaryRowsForEntity,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  seedInboundEmail,
  seedMailbox,
  startSummaryHarness,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = { dependsOnModules: ['communication_channels', 'messages', 'ai_assistant'] }

/**
 * TC-CRM-EMAIL-SUM-002: a stored summary is never served to a viewer who reads
 * a different set of messages.
 *
 * One thread holds a private email of user A and an email A marked shared. A
 * generates a summary of both. Teammate B, who holds `customers.email.summarize`
 * but reads only the shared email, gets a fresh generation: a second model
 * request whose body does not contain the private text, and a summary that
 * differs from A's row. Each of them then gets their own row back from cache,
 * and the private email itself answers B with 404.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-002: email thread summary privacy between two users', () => {
  useRaisedExternalEmailBudget()
  bootstrapSummaryRuntimeBeforeAll()

  test('a teammate who cannot read the private email gets a summary built without it', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const threadId = randomUUID()
    const tracker = createSummaryFixtureTracker(adminToken)
    let harness: SummaryHarness | null = null
    try {
      harness = await startSummaryHarness()
      const owner = await createMinimalRoleUser(request, {
        label: 'sum-002-owner',
        features: [...MAILBOX_OWNER_FEATURES, SUMMARIZE_FEATURE],
      })
      tracker.scopedActors.push(owner)
      const teammate = await createMinimalRoleUser(request, {
        label: 'sum-002-teammate',
        features: ['customers.people.view', 'customers.interactions.view', SUMMARIZE_FEATURE],
      })
      tracker.scopedActors.push(teammate)
      const personEmail = `crm-email-sum-002-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, owner.token, {
        label: `Sum002 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, owner.token, '002')

      const privateText = `PRIVATE-TEXT-${stamp} confidential discount terms`
      const sharedText = `SHARED-TEXT-${stamp} delivery is planned for Friday`
      const privateEmail = await seedInboundEmail(request, tracker, owner.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 002 private ${stamp}`,
        bodyText: privateText,
        threadId,
        messageId: `<sum-002-private-${stamp}@example.com>`,
      })
      const sharedEmail = await seedInboundEmail(request, tracker, owner.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 002 shared ${stamp}`,
        bodyText: sharedText,
        threadId,
        messageId: `<sum-002-shared-${stamp}@example.com>`,
        inReplyTo: `<sum-002-private-${stamp}@example.com>`,
      })
      const share = await apiRequest(
        request,
        'PATCH',
        `/api/customers/interactions/${sharedEmail.interactionId}/visibility`,
        { token: owner.token, data: { visibility: 'shared' } },
      )
      expect(share.status(), 'the author marks one email shared').toBe(200)

      const ownerFirst = await harness.post(sharedEmail.interactionId, { kind: 'session-cookie', token: owner.token })
      expect(ownerFirst.status, `owner POST: ${JSON.stringify(ownerFirst.body)}`).toBe(200)
      expect(ownerFirst.body).toMatchObject({ ok: true, cached: false, messageCount: 2 })
      expect(harness.chatRequests(), "the owner's generation makes one model request").toHaveLength(1)
      expect(harness.chatRequests()[0].raw, "the owner's prompt holds the private email").toContain(privateText)
      expect(harness.chatRequests()[0].raw, "the owner's prompt holds the shared email").toContain(sharedText)

      const teammateFirst = await harness.post(sharedEmail.interactionId, {
        kind: 'session-cookie',
        token: teammate.token,
      })
      expect(teammateFirst.status, `teammate POST: ${JSON.stringify(teammateFirst.body)}`).toBe(200)
      expect(teammateFirst.body, "the owner's row is not a cache hit for the teammate").toMatchObject({
        ok: true,
        cached: false,
        messageCount: 1,
      })
      expect(harness.chatRequests(), 'the teammate triggers a second model request').toHaveLength(2)
      expect(harness.chatRequests()[1].raw, "the teammate's prompt holds the shared email").toContain(sharedText)
      expect(harness.chatRequests()[1].raw, "the teammate's prompt never holds the private email").not.toContain(
        privateText,
      )
      expect(teammateFirst.body?.summary, "the teammate's result is not the owner's row").not.toBe(
        ownerFirst.body?.summary,
      )
      expect(await countSummaryRowsForEntity(personId), 'each readable message set has its own row').toBe(2)

      const hidden = await harness.post(privateEmail.interactionId, { kind: 'session-cookie', token: teammate.token })
      expect(hidden.status, 'the private email is not found for the teammate').toBe(404)

      const teammateSecond = await harness.post(sharedEmail.interactionId, {
        kind: 'session-cookie',
        token: teammate.token,
      })
      expect(teammateSecond.body).toMatchObject({ ok: true, cached: true, summary: teammateFirst.body?.summary })
      const ownerSecond = await harness.post(sharedEmail.interactionId, { kind: 'session-cookie', token: owner.token })
      expect(ownerSecond.body).toMatchObject({ ok: true, cached: true, summary: ownerFirst.body?.summary })
      expect(ownerSecond.body?.summary, "the owner's cached row is never the teammate's").not.toBe(
        teammateSecond.body?.summary,
      )
      expect(harness.chatRequests(), 'cache hits make no model request').toHaveLength(2)
    } finally {
      await finishSummaryScenario(request, tracker, harness)
    }
  })
})
