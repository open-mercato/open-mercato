import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import {
  MAILBOX_OWNER_FEATURES,
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  bootstrapSummaryRuntimeBeforeAll,
  buildDigestSummary,
  countSummaryAgentRuns,
  countSummaryRowsForEntity,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  readUserDisplayName,
  readUserMessageText,
  seedInboundEmail,
  seedMailbox,
  sendReplyOnPerson,
  settleEmailQueues,
  startSummaryHarness,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = { dependsOnModules: ['communication_channels', 'messages', 'ai_assistant'] }

/**
 * TC-CRM-EMAIL-SUM-001: `POST /api/customers/interactions/{id}/thread-summary`
 * generates a summary once and then answers from the stored row.
 *
 * The thread holds an inbound email of the person and a reply sent by the
 * viewer, so a viewer-relative label would have something to attach to. The
 * route runs in-process against the fake model: the first call makes exactly
 * one model request whose user message names the staff sender only as
 * "Team member 1", without the viewer's name or the address of the mailbox
 * the reply was sent from, stores one row and no agent run trace; the second call
 * returns the same text with `cached: true` and makes no model request.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-001: email thread summary generation and cache hit', () => {
  useRaisedExternalEmailBudget()
  bootstrapSummaryRuntimeBeforeAll()

  test('the first POST generates one summary and the second answers from the stored row', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const threadId = randomUUID()
    const tracker = createSummaryFixtureTracker(adminToken)
    let harness: SummaryHarness | null = null
    try {
      harness = await startSummaryHarness()
      const viewer = await createMinimalRoleUser(request, {
        label: 'sum-001-viewer',
        features: [...MAILBOX_OWNER_FEATURES, SUMMARIZE_FEATURE],
      })
      tracker.scopedActors.push(viewer)
      const viewerName = await readUserDisplayName(request, adminToken, viewer.userId)
      const personEmail = `crm-email-sum-001-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, viewer.token, {
        label: `Sum001 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, viewer.token, '001')

      const inboundBody = `Please send the signed contract for order ${stamp}.`
      const replyBody = `The signed contract for order ${stamp} is attached.`
      const inbound = await seedInboundEmail(request, tracker, viewer.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: `Summary 001 inbound ${stamp}`,
        bodyText: inboundBody,
        threadId,
        messageId: `<sum-001-inbound-${stamp}@example.com>`,
      })
      const reply = await sendReplyOnPerson(request, tracker, viewer.token, {
        mailbox,
        personId,
        to: personEmail,
        subject: `Summary 001 reply ${stamp}`,
        body: replyBody,
        parentMessageId: inbound.messageId,
      })
      expect(reply.threadId, 'the reply joins the thread of the inbound email').toBe(threadId)
      await settleEmailQueues()

      const first = await harness.post(inbound.interactionId, { kind: 'session-cookie', token: viewer.token })
      expect(first.status, `first POST: ${JSON.stringify(first.body)}`).toBe(200)
      expect(first.body).toMatchObject({ ok: true, cached: false, sentiment: 'neutral', messageCount: 2 })

      const requestsAfterFirst = harness.chatRequests()
      expect(requestsAfterFirst, 'the first POST makes exactly one model request').toHaveLength(1)
      expect(first.body?.summary, 'the answer is the model output for this prompt').toBe(
        buildDigestSummary(requestsAfterFirst[0]).summary,
      )

      const userMessage = readUserMessageText(requestsAfterFirst[0])
      expect(userMessage, 'the prompt holds the inbound email').toContain(inboundBody)
      expect(userMessage, 'the prompt holds the reply').toContain(replyBody)
      expect(userMessage, 'the staff sender is labelled neutrally').toContain('Team member 1')
      expect(userMessage, 'the prompt has no viewer-relative label').not.toMatch(/\bYou\b/)
      expect(userMessage, "the prompt does not name the viewer").not.toContain(viewerName)
      expect(userMessage, 'the prompt does not hold the staff mailbox address').not.toContain(mailbox.address)
      expect(await countSummaryRowsForEntity(personId), 'one summary row is stored').toBe(1)

      const second = await harness.post(inbound.interactionId, { kind: 'session-bearer', token: viewer.token })
      expect(second.status, `second POST: ${JSON.stringify(second.body)}`).toBe(200)
      expect(second.body).toMatchObject({
        ok: true,
        cached: true,
        summary: first.body?.summary,
        sentiment: first.body?.sentiment,
        messageCount: 2,
      })
      expect(harness.chatRequests(), 'the cache hit makes no model request').toHaveLength(1)
      expect(await countSummaryRowsForEntity(personId), 'the cache hit stores nothing').toBe(1)
      expect(
        await countSummaryAgentRuns(viewer.tenantId, viewer.userId),
        'no agent run trace is stored for the summarizer',
      ).toBe(0)
    } finally {
      await finishSummaryScenario(request, tracker, harness)
    }
  })
})
