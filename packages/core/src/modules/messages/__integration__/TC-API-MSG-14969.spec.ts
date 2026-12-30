import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { composeMessageWithToken } from './helpers'
import { drainDeliveryUntil, readMessageParticipants } from './deliveryFixtures'
import {
  isSchedulingAvailable,
  makeScheduledMessageDue,
  QA_RECIPIENTS,
  readMessageScheduleRow,
  runScheduledRelease,
  scheduledAtInMinutes,
  useRaisedExternalEmailBudget,
} from './scheduledSendFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'messages', 'scheduler'] }

function resolveQueueBaseDir(): string {
  const appRoot = process.env.OM_TEST_APP_ROOT?.trim()
    ? path.resolve(process.env.OM_TEST_APP_ROOT as string)
    : path.resolve(process.cwd(), 'apps/mercato')
  return process.env.QUEUE_BASE_DIR?.trim() || path.resolve(appRoot, '.mercato/queue')
}

async function softDeleteMessages(messageIds: Array<string | null>): Promise<void> {
  const ids = messageIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return
  await withClient((client) => client.query(
    'update messages set deleted_at = now() where id = any($1::uuid[])',
    [ids],
  )).catch(() => {})
}

/**
 * TC-API-MSG-14969: a deactivated author's scheduled message must not be sent.
 * Covers:
 * 1. Deactivating the author via `PUT /api/auth/users` (`isConfirmed: false`) returns
 *    their scheduled message to drafts while an active author's scheduled message sends.
 * 2. Even if deactivation happens without an event (`is_confirmed = false` directly in DB),
 *    the release tick (`validateScheduledDelivery`) returns the due message to drafts
 *    without sending any email.
 * 3. If an email job is already queued when the author is deactivated, `send-email.worker`
 *    refuses delivery and marks the participant permanently failed.
 */
test.describe('TC-API-MSG-14969: deactivated author scheduled message protection', () => {
  useRaisedExternalEmailBudget()

  test('returns deactivated author scheduled message to draft while active control sends normally', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isSchedulingAvailable(request, adminToken)), 'scheduler module is not enabled')

    const { tenantId, organizationId } = getTokenScope(adminToken)
    const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
    if (seedingAvailable) {
      await seedSystemEmailChannel(request, adminToken)
      await clearCapturedSystemEmails(request, adminToken)
    }

    const stamp = randomUUID().slice(0, 8)
    const password = `${randomUUID()}Aa1!`
    const activeEmail = `qa-14969-active-${stamp}@example.com`
    const deactivatedEmail = `qa-14969-deact-${stamp}@example.com`
    const activeSubject = `QA TC-API-MSG-14969 active ${stamp}`
    const deactivatedSubject = `QA TC-API-MSG-14969 deactivated ${stamp}`

    let roleId: string | null = null
    let activeUserId: string | null = null
    let deactivatedUserId: string | null = null
    let activeMessageId: string | null = null
    let deactivatedMessageId: string | null = null

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-14969-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['messages.view', 'messages.compose', 'messages.email'],
        organizations: [organizationId],
      })

      activeUserId = await createUserFixture(request, adminToken, {
        email: activeEmail,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA 14969 Active',
      })
      deactivatedUserId = await createUserFixture(request, adminToken, {
        email: deactivatedEmail,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA 14969 Deactivated',
      })

      const activeToken = await getAuthToken(request, activeEmail, password)
      const deactivatedToken = await getAuthToken(request, deactivatedEmail, password)

      activeMessageId = await composeMessageWithToken(request, activeToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[0]],
        recipients: [],
        subject: activeSubject,
        body: 'Scheduled message from active author.',
        sendViaEmail: true,
        scheduledAt: scheduledAtInMinutes(30),
      })
      deactivatedMessageId = await composeMessageWithToken(request, deactivatedToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[1]],
        recipients: [],
        subject: deactivatedSubject,
        body: 'Scheduled message from deactivated author.',
        sendViaEmail: true,
        scheduledAt: scheduledAtInMinutes(30),
      })

      expect((await readMessageScheduleRow(activeMessageId))?.status).toBe('scheduled')
      expect((await readMessageScheduleRow(deactivatedMessageId))?.status).toBe('scheduled')

      const deactivateRes = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: adminToken,
        data: { id: deactivatedUserId, isConfirmed: false },
      })
      expect(deactivateRes.status(), 'deactivating author succeeds').toBe(200)

      await expect.poll(
        async () => {
          await drainIntegrationQueue('events')
          return (await readMessageScheduleRow(deactivatedMessageId as string))?.status
        },
        { timeout: 15_000, message: 'deactivated author scheduled message returns to draft immediately' },
      ).toBe('draft')

      expect(await readMessageScheduleRow(deactivatedMessageId)).toMatchObject({
        status: 'draft',
        is_draft: true,
        scheduled_at: null,
        sent_at: null,
      })
      expect((await readMessageScheduleRow(activeMessageId))?.status).toBe('scheduled')

      await makeScheduledMessageDue(activeMessageId)
      await runScheduledRelease(adminToken)

      if (seedingAvailable) {
        await drainDeliveryUntil(async () => {
          await drainIntegrationQueue('messages-email')
          const participants = await readMessageParticipants(request, activeToken, activeMessageId as string)
          return participants.length === 1 && participants[0].deliveryStatus === 'sent'
        }, 'active author scheduled message email delivery')
      } else {
        await drainIntegrationQueue('messages-email')
      }

      const activeRow = await readMessageScheduleRow(activeMessageId)
      expect(activeRow).toMatchObject({ status: 'sent', is_draft: false, scheduled_at: null })
      expect(activeRow?.sent_at).not.toBeNull()

      const deactivatedRow = await readMessageScheduleRow(deactivatedMessageId)
      expect(deactivatedRow).toMatchObject({ status: 'draft', is_draft: true, scheduled_at: null, sent_at: null })

      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === activeSubject)).toHaveLength(1)
        expect(captured.filter((email) => email.metadata?.subject === deactivatedSubject)).toHaveLength(0)
      }
    } finally {
      await softDeleteMessages([activeMessageId, deactivatedMessageId])
      await deleteUserIfExists(request, adminToken, activeUserId)
      await deleteUserIfExists(request, adminToken, deactivatedUserId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })

  test('reverts due scheduled message to draft on unannounced deactivation and refuses queued worker mail', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isSchedulingAvailable(request, adminToken)), 'scheduler module is not enabled')

    const { tenantId, organizationId } = getTokenScope(adminToken)
    const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
    if (seedingAvailable) {
      await seedSystemEmailChannel(request, adminToken)
      await clearCapturedSystemEmails(request, adminToken)
    }

    const stamp = randomUUID().slice(0, 8)
    const password = `${randomUUID()}Aa1!`
    const authorEmail = `qa-14969-silent-${stamp}@example.com`
    const scheduledSubject = `QA TC-API-MSG-14969 silent ${stamp}`
    const queuedSubject = `QA TC-API-MSG-14969 queued ${stamp}`

    let roleId: string | null = null
    let authorId: string | null = null
    let scheduledMessageId: string | null = null
    let queuedMessageId: string | null = null

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-14969-silent-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['messages.view', 'messages.compose', 'messages.email'],
        organizations: [organizationId],
      })

      authorId = await createUserFixture(request, adminToken, {
        email: authorEmail,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA 14969 Silent Deactivation',
      })
      const authorToken = await getAuthToken(request, authorEmail, password)

      scheduledMessageId = await composeMessageWithToken(request, authorToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[0]],
        recipients: [],
        subject: scheduledSubject,
        body: 'Scheduled message before unannounced deactivation.',
        sendViaEmail: true,
        scheduledAt: scheduledAtInMinutes(30),
      })

      queuedMessageId = await composeMessageWithToken(request, authorToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[2]],
        recipients: [],
        subject: queuedSubject,
        body: 'Already queued email before worker executes.',
        sendViaEmail: true,
        isDraft: true,
      })

      // Deactivate directly in DB (no auth.user.updated event), leaving the scheduled message in status='scheduled'.
      await withClient((client) => client.query(
        'update users set is_confirmed = false where id = $1 and tenant_id = $2',
        [authorId, tenantId],
      ))

      expect((await readMessageScheduleRow(scheduledMessageId))?.status).toBe('scheduled')

      await makeScheduledMessageDue(scheduledMessageId)
      await runScheduledRelease(adminToken)
      await drainIntegrationQueue('messages-email')

      expect(await readMessageScheduleRow(scheduledMessageId)).toMatchObject({
        status: 'draft',
        is_draft: true,
        scheduled_at: null,
        sent_at: null,
      })

      // Simulate a message that was already flipped to sent and queued in messages-email right before deactivation.
      await withClient(async (client) => {
        await client.query(
          `update messages
              set status = 'sent', is_draft = false, sent_at = now(), email_delivery_route = 'system'
            where id = $1 and tenant_id = $2`,
          [queuedMessageId, tenantId],
        )
        await client.query(
          `update message_external_participants
              set delivery_status = 'pending', next_attempt_at = null
            where message_id = $1 and tenant_id = $2`,
          [queuedMessageId, tenantId],
        )
      })

      const emailQueue = createQueue<{
        type: 'external_participants'
        messageId: string
        tenantId: string
        organizationId: string
      }>('messages-email', 'local', { baseDir: resolveQueueBaseDir() })
      try {
        await emailQueue.enqueue({
          type: 'external_participants',
          messageId: queuedMessageId,
          tenantId,
          organizationId,
        })
      } finally {
        await emailQueue.close()
      }

      await expect.poll(
        async () => {
          await drainIntegrationQueue('messages-email')
          const rows = await withClient(async (client) => {
            const res = await client.query<{ delivery_status: string | null; sent_at: Date | null }>(
              'select delivery_status, sent_at from message_external_participants where message_id = $1 and tenant_id = $2',
              [queuedMessageId, tenantId],
            )
            return res.rows
          })
          return rows[0] ?? null
        },
        { timeout: 15_000, message: 'send-email worker refuses queued delivery for deactivated author' },
      ).toMatchObject({ delivery_status: 'failed', sent_at: null })

      const queuedSummary = await withClient(async (client) => {
        const res = await client.query<{ external_email_sent_at: Date | null; external_email_error: string | null }>(
          'select external_email_sent_at, external_email_error from messages where id = $1 and tenant_id = $2',
          [queuedMessageId, tenantId],
        )
        return res.rows[0] ?? null
      })
      expect(queuedSummary?.external_email_sent_at).toBeNull()
      expect(queuedSummary?.external_email_error).toBeTruthy()

      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === scheduledSubject)).toHaveLength(0)
        expect(captured.filter((email) => email.metadata?.subject === queuedSubject)).toHaveLength(0)
      }
    } finally {
      await softDeleteMessages([scheduledMessageId, queuedMessageId])
      await deleteUserIfExists(request, adminToken, authorId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
