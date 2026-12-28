import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import { drainEventsQueue } from './helpers/inboundEmail'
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

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'

async function expectSummaryRowsAfterCleanup(personId: string, expected: number, message: string): Promise<void> {
  await expect
    .poll(
      async () => {
        await drainEventsQueue()
        return countSummaryRowsForEntity(personId)
      },
      { message, intervals: [250, 500, 1000], timeout: 30_000 },
    )
    .toBe(expected)
}

/**
 * TC-CRM-EMAIL-SUM-004: stored summaries follow the lifecycle of their sources.
 *
 * A person has two email threads with one stored summary each. Deleting one
 * email interaction removes every summary row of that person (the persistent
 * `customers.interaction.deleted` subscriber, delivered through the `events`
 * queue), so the other thread regenerates on the next call. Deleting the
 * person removes the row that was stored after that.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-004: email thread summary lifecycle cleanup', () => {
  useRaisedExternalEmailBudget()
  bootstrapSummaryRuntimeBeforeAll()

  test('deleting an email and then the person removes the stored summaries', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const tracker = createSummaryFixtureTracker(adminToken)
    let harness: SummaryHarness | null = null
    try {
      harness = await startSummaryHarness()
      const owner = await createMinimalRoleUser(request, {
        label: 'sum-004-owner',
        features: [...MAILBOX_OWNER_FEATURES, SUMMARIZE_FEATURE],
      })
      tracker.scopedActors.push(owner)
      const session = { kind: 'session-cookie' as const, token: owner.token }
      const personEmail = `crm-email-sum-004-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, owner.token, {
        label: `Sum004 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, owner.token, '004')
      const firstEmail = await seedInboundEmail(request, tracker, owner.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 004 first ${stamp}`,
        bodyText: `First thread ${stamp}: the invoice total looks wrong.`,
        threadId: randomUUID(),
        messageId: `<sum-004-first-${stamp}@example.com>`,
      })
      const secondEmail = await seedInboundEmail(request, tracker, owner.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 004 second ${stamp}`,
        bodyText: `Second thread ${stamp}: thanks for the quick delivery.`,
        threadId: randomUUID(),
        messageId: `<sum-004-second-${stamp}@example.com>`,
      })

      const firstSummary = await harness.post(firstEmail.interactionId, session)
      expect(firstSummary.body, `first thread: ${JSON.stringify(firstSummary.body)}`).toMatchObject({
        ok: true,
        cached: false,
      })
      const secondSummary = await harness.post(secondEmail.interactionId, session)
      expect(secondSummary.body, `second thread: ${JSON.stringify(secondSummary.body)}`).toMatchObject({
        ok: true,
        cached: false,
      })
      expect(await countSummaryRowsForEntity(personId), 'each thread has a stored summary').toBe(2)
      expect(harness.chatRequests()).toHaveLength(2)

      const deleteEmail = await apiRequest(
        request,
        'DELETE',
        `${INTERACTIONS_PATH}?id=${encodeURIComponent(firstEmail.interactionId)}`,
        { token: owner.token },
      )
      expect(deleteEmail.ok(), `DELETE email interaction returned ${deleteEmail.status()}`).toBeTruthy()
      await expectSummaryRowsAfterCleanup(personId, 0, "deleting an email removes the person's summary rows")

      const deletedAnchor = await harness.post(firstEmail.interactionId, session)
      expect(deletedAnchor.status, 'the deleted email is no longer a summary anchor').toBe(404)

      const regenerated = await harness.post(secondEmail.interactionId, session)
      expect(regenerated.body, `regeneration: ${JSON.stringify(regenerated.body)}`).toMatchObject({
        ok: true,
        cached: false,
      })
      expect(harness.chatRequests(), 'the surviving thread is generated again').toHaveLength(3)
      expect(await countSummaryRowsForEntity(personId), 'the regenerated summary is stored').toBe(1)

      const deletePerson = await apiRequest(request, 'DELETE', `${PEOPLE_PATH}?id=${encodeURIComponent(personId)}`, {
        token: owner.token,
      })
      expect(deletePerson.ok(), `DELETE person returned ${deletePerson.status()}`).toBeTruthy()
      await expectSummaryRowsAfterCleanup(personId, 0, 'deleting the person removes the remaining summary rows')
    } finally {
      await finishSummaryScenario(request, tracker, harness)
    }
  })
})
