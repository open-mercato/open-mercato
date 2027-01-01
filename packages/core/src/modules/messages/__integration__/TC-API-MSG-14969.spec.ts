import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { createQueue } from '@open-mercato/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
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

const RELEASE_QUEUE = 'messages-scheduled-release'
const LOCK_WAIT_MS = 15_000

function resolveQueueBaseDir(): string {
  return process.env.QUEUE_BASE_DIR?.trim() || path.resolve(resolveAppRoot(), '.mercato/queue')
}

function areIntegrationWorkersManaged(): boolean {
  return (
    parseBooleanToken(process.env.AUTO_SPAWN_WORKERS)
    ?? parseBooleanToken(process.env.OM_AUTO_SPAWN_WORKERS)
    ?? true
  )
}

function startReleaseWorker(): {
  exited: Promise<number | null>
  hasExited: () => boolean
  output: () => string
  stop: () => Promise<void>
} {
  const appRoot = resolveAppRoot()
  const runner = createRequire(path.join(appRoot, 'package.json')).resolve('@open-mercato/core/helpers/integration/queue-runner')
  const child = spawn(process.execPath, [runner], {
    cwd: appRoot,
    env: {
      ...process.env,
      OM_INTEGRATION_APP_ROOT: appRoot,
      OM_INTEGRATION_QUEUE_NAME: RELEASE_QUEUE,
      OM_INTEGRATION_QUEUE_JOB_LIMIT: '1',
      OM_CACHE_SAFETY_ALWAYS_CONSISTENT: 'true',
      QUEUE_BASE_DIR: resolveQueueBaseDir(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let done = false
  child.stdout?.on('data', (chunk) => { output += chunk.toString() })
  child.stderr?.on('data', (chunk) => { output += chunk.toString() })
  const exited = new Promise<number | null>((resolve) => {
    child.on('error', () => { done = true; resolve(-1) })
    child.on('close', (code) => { done = true; resolve(code) })
  })
  return {
    exited,
    hasExited: () => done,
    output: () => output,
    stop: async () => {
      if (done) return
      child.kill('SIGTERM')
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          setTimeout(() => {
            if (!done) child.kill('SIGKILL')
            resolve()
          }, 3_000)
        }),
      ])
      if (!done) await exited
    },
  }
}

async function enqueueScheduledRelease(scope: { tenantId: string; organizationId: string }): Promise<void> {
  const queue = createQueue<{ scope: { tenantId: string; organizationId: string } }>(RELEASE_QUEUE, 'local', {
    baseDir: resolveQueueBaseDir(),
  })
  try {
    await queue.enqueue({ scope })
  } finally {
    await queue.close()
  }
}

async function findLockWaiterForBlocker(
  blockerPid: number,
  options?: { waiterPid?: number },
): Promise<{ pid: number; query: string } | null> {
  return withClient(async (client) => {
    const result = options?.waiterPid !== undefined
      ? await client.query<{ pid: number; query: string }>(
          `select pid, query
             from pg_stat_activity
            where datname = current_database()
              and pid = $2
              and wait_event_type = 'Lock'
              and $1 = any(pg_blocking_pids(pid))
            limit 1`,
          [blockerPid, options.waiterPid],
        )
      : await client.query<{ pid: number; query: string }>(
          `select pid, query
             from pg_stat_activity
            where datname = current_database()
              and wait_event_type = 'Lock'
              and $1 = any(pg_blocking_pids(pid))
            limit 1`,
          [blockerPid],
        )
    return result.rows[0] ?? null
  })
}

async function readMessageConcurrencyRow(messageId: string) {
  return withClient(async (client) => {
    const res = await client.query<{
      status: string
      is_draft: boolean
      scheduled_at: Date | null
      sent_at: Date | null
      scheduled_release_attempts: number
      external_email_error: string | null
    }>(
      `select status, is_draft, scheduled_at, sent_at, scheduled_release_attempts, external_email_error
         from messages
        where id = $1`,
      [messageId],
    )
    return res.rows[0] ?? null
  })
}

async function readExternalParticipantsDb(messageId: string, tenantId: string) {
  return withClient(async (client) => {
    const res = await client.query<{
      delivery_status: string | null
      delivery_error: string | null
      sent_at: Date | null
    }>(
      `select delivery_status, delivery_error, sent_at
         from message_external_participants
        where message_id = $1 and tenant_id = $2`,
      [messageId, tenantId],
    )
    return res.rows
  })
}

async function countMessageNotifications(messageId: string): Promise<number> {
  return withClient(async (client) => {
    const res = await client.query<{ total: string }>(
      'select count(*) as total from notifications where source_entity_id = $1',
      [messageId],
    )
    return Number(res.rows[0]?.total ?? 0)
  })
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
 * 4. Concurrent PostgreSQL serialization between `flipReleasedMessage` (`SELECT ... FOR SHARE`
 *    on `users`) and `UPDATE users SET is_confirmed = false`: both deactivation-first and
 *    release-first orderings serialize via real row locks, assert committed state and
 *    delivery/event effects, and repeat the release to verify no duplicate effect.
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

  test('serializes concurrent deactivation-first against flipReleasedMessage and reverts to draft with idempotent repeat', async ({ request }) => {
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
    const authorEmail = `qa-14969-race-deact-${stamp}@example.com`
    const subject = `QA TC-API-MSG-14969 race deactivation-first ${stamp}`

    let roleId: string | null = null
    let authorId: string | null = null
    let messageId: string | null = null
    const workerRef: { current: ReturnType<typeof startReleaseWorker> | null } = { current: null }

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-14969-race-deact-${stamp}`,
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
        name: 'QA 14969 Race Deactivation First',
      })
      const authorToken = await getAuthToken(request, authorEmail, password)

      messageId = await composeMessageWithToken(request, authorToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[0]],
        recipients: [],
        subject,
        body: 'Concurrent deactivation-first release regression.',
        sendViaEmail: true,
        scheduledAt: scheduledAtInMinutes(30),
      })

      const managedWorkers = areIntegrationWorkersManaged()
      let waiter: { pid: number; query: string } | null = null
      let statusWhileBlocked: string | null = null
      let workerExitedBeforeCommit = false

      await withClient(async (deactivationClient) => {
        await deactivationClient.query('begin')
        let committed = false
        try {
          await deactivationClient.query(`set local statement_timeout = '30s'`)
          const deactivationPid = (
            await deactivationClient.query<{ pid: number }>('select pg_backend_pid() as pid')
          ).rows[0].pid
          const updated = await deactivationClient.query(
            'update users set is_confirmed = false where id = $1 and tenant_id = $2',
            [authorId, tenantId],
          )
          expect(updated.rowCount).toBe(1)

          await makeScheduledMessageDue(messageId as string)
          await enqueueScheduledRelease({ tenantId, organizationId })
          const startedWorker = managedWorkers ? null : startReleaseWorker()
          workerRef.current = startedWorker

          const deadline = Date.now() + LOCK_WAIT_MS
          while (Date.now() < deadline) {
            waiter = await findLockWaiterForBlocker(deactivationPid)
            if (waiter) break
            const current = await readMessageConcurrencyRow(messageId as string)
            if (current?.status === 'sent' || current?.status === 'draft') break
            if (startedWorker?.hasExited() && current?.status !== 'releasing') break
            await new Promise((resolve) => setTimeout(resolve, 100))
          }

          statusWhileBlocked = (await readMessageConcurrencyRow(messageId as string))?.status ?? null
          workerExitedBeforeCommit = startedWorker ? startedWorker.hasExited() : false

          await deactivationClient.query('commit')
          committed = true
        } finally {
          if (!committed) await deactivationClient.query('rollback').catch(() => {})
        }
      })

      const activeWorker = workerRef.current
      if (activeWorker) {
        const exitCode = await activeWorker.exited
        expect(exitCode, `release worker exits cleanly: ${activeWorker.output()}`).toBe(0)
      }

      await expect.poll(
        async () => {
          await drainIntegrationQueue(RELEASE_QUEUE)
          await drainIntegrationQueue('events')
          await drainIntegrationQueue('messages-email')
          return (await readMessageConcurrencyRow(messageId as string))?.status ?? null
        },
        { timeout: 15_000, message: 'deactivation-first race settles message to draft' },
      ).toBe('draft')

      expect(
        waiter,
        `flipReleasedMessage must block on uncommitted author deactivation FOR SHARE lock${activeWorker ? `: ${activeWorker.output()}` : ''}`,
      ).not.toBeNull()
      expect(statusWhileBlocked).toBe('releasing')
      if (activeWorker) {
        expect(workerExitedBeforeCommit).toBe(false)
      }

      const settledRow = await readMessageConcurrencyRow(messageId)
      expect(settledRow).toMatchObject({
        status: 'draft',
        is_draft: true,
        scheduled_at: null,
        sent_at: null,
        scheduled_release_attempts: 1,
        external_email_error: null,
      })
      expect(await readExternalParticipantsDb(messageId, tenantId)).toEqual([
        { delivery_status: null, delivery_error: null, sent_at: null },
      ])
      expect(await countMessageNotifications(messageId)).toBe(0)
      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === subject)).toHaveLength(0)
      }

      // Deterministic repeat-release: re-running the release tick must not re-claim or send.
      await runScheduledRelease(adminToken)
      await drainIntegrationQueue('messages-email')

      expect(await readMessageConcurrencyRow(messageId)).toMatchObject({
        status: 'draft',
        is_draft: true,
        scheduled_at: null,
        sent_at: null,
        scheduled_release_attempts: 1,
        external_email_error: null,
      })
      expect(await readExternalParticipantsDb(messageId, tenantId)).toEqual([
        { delivery_status: null, delivery_error: null, sent_at: null },
      ])
      expect(await countMessageNotifications(messageId)).toBe(0)
      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === subject)).toHaveLength(0)
      }
    } finally {
      await workerRef.current?.stop()
      await softDeleteMessages([messageId])
      await deleteUserIfExists(request, adminToken, authorId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })

  test('serializes concurrent release-first so deactivation waits on flipReleasedMessage and repeat release is idempotent', async ({ request }) => {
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
    const authorEmail = `qa-14969-race-rel-${stamp}@example.com`
    const subject = `QA TC-API-MSG-14969 race release-first ${stamp}`

    let roleId: string | null = null
    let authorId: string | null = null
    let messageId: string | null = null
    const workerRef: { current: ReturnType<typeof startReleaseWorker> | null } = { current: null }

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-14969-race-rel-${stamp}`,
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
        name: 'QA 14969 Race Release First',
      })
      const authorToken = await getAuthToken(request, authorEmail, password)

      messageId = await composeMessageWithToken(request, authorToken, {
        visibility: 'public',
        externalEmails: [QA_RECIPIENTS[0]],
        recipients: [],
        subject,
        body: 'Concurrent release-first regression.',
        sendViaEmail: true,
        scheduledAt: scheduledAtInMinutes(30),
      })

      const managedWorkers = areIntegrationWorkersManaged()
      let releaseWaiter: { pid: number; query: string } | null = null
      let deactivationWaiter: { pid: number; query: string } | null = null
      let deactivationSettledBeforeBarrierRelease = true

      await withClient(async (barrierClient) => {
        await barrierClient.query('begin')
        let barrierClosed = false
        try {
          await barrierClient.query(`set local statement_timeout = '30s'`)
          const barrierPid = (
            await barrierClient.query<{ pid: number }>('select pg_backend_pid() as pid')
          ).rows[0].pid
          const locked = await barrierClient.query(
            'select id from message_external_participants where message_id = $1 and tenant_id = $2 for update',
            [messageId, tenantId],
          )
          expect(locked.rowCount).toBe(1)

          await makeScheduledMessageDue(messageId as string)
          await enqueueScheduledRelease({ tenantId, organizationId })
          const startedWorker = managedWorkers ? null : startReleaseWorker()
          workerRef.current = startedWorker

          const releaseDeadline = Date.now() + LOCK_WAIT_MS
          while (Date.now() < releaseDeadline) {
            releaseWaiter = await findLockWaiterForBlocker(barrierPid)
            if (releaseWaiter) break
            const current = await readMessageConcurrencyRow(messageId as string)
            if (current?.status === 'sent' || current?.status === 'draft') break
            if (startedWorker?.hasExited() && current?.status !== 'releasing') break
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          expect(
            releaseWaiter,
            `flipReleasedMessage must pause on participant lock barrier${startedWorker ? `: ${startedWorker.output()}` : ''}`,
          ).not.toBeNull()

          const releasePid = releaseWaiter!.pid

          await withClient(async (deactivationClient) => {
            await deactivationClient.query(`set statement_timeout = '30s'`)
            const deactivatePid = (
              await deactivationClient.query<{ pid: number }>('select pg_backend_pid() as pid')
            ).rows[0].pid
            let deactivationSettled = false
            const deactivationPromise = deactivationClient
              .query('update users set is_confirmed = false where id = $1 and tenant_id = $2', [authorId, tenantId])
              .finally(() => {
                deactivationSettled = true
              })
            // Attach a noop rejection handler immediately so early exits before `await` never trigger unhandledRejection.
            deactivationPromise.catch(() => {})

            let pollError: unknown = null
            try {
              const waitDeadline = Date.now() + LOCK_WAIT_MS
              while (Date.now() < waitDeadline) {
                deactivationWaiter = await findLockWaiterForBlocker(releasePid, { waiterPid: deactivatePid })
                if (deactivationWaiter || deactivationSettled) break
                await new Promise((resolve) => setTimeout(resolve, 100))
              }
              deactivationSettledBeforeBarrierRelease = deactivationSettled
            } catch (error) {
              pollError = error
            } finally {
              await barrierClient.query('commit')
              barrierClosed = true
            }

            if (pollError) {
              await deactivationPromise.catch(() => {})
              throw pollError
            }

            const deactivationResult = await deactivationPromise
            expect(deactivationResult.rowCount).toBe(1)
          })
        } finally {
          if (!barrierClosed) await barrierClient.query('rollback').catch(() => {})
        }
      })

      const activeWorker = workerRef.current
      if (activeWorker) {
        const exitCode = await activeWorker.exited
        expect(exitCode, `release worker exits cleanly: ${activeWorker.output()}`).toBe(0)
      }

      expect(
        deactivationWaiter,
        'author deactivation must wait on flipReleasedMessage FOR SHARE lock until release commits',
      ).not.toBeNull()
      expect(deactivationSettledBeforeBarrierRelease).toBe(false)

      // Release committed sent and announced messages.message.sent; once deactivation committed
      // immediately after, send-email.worker still refuses external delivery for the deactivated author.
      await expect.poll(
        async () => {
          await drainIntegrationQueue(RELEASE_QUEUE)
          await drainIntegrationQueue('events')
          await drainIntegrationQueue('messages-email')
          const rows = await readExternalParticipantsDb(messageId as string, tenantId)
          return rows[0]?.delivery_status ?? null
        },
        { timeout: 15_000, message: 'queued email delivery fails closed after post-flip deactivation' },
      ).toBe('failed')

      const committedRow = await readMessageConcurrencyRow(messageId)
      expect(committedRow).toMatchObject({
        status: 'sent',
        is_draft: false,
        scheduled_at: null,
        scheduled_release_attempts: 1,
      })
      expect(committedRow?.sent_at).not.toBeNull()
      expect(committedRow?.external_email_error).toBeTruthy()
      const firstSentAtMs = committedRow!.sent_at!.getTime()

      const authorConfirmed = await withClient(async (client) => {
        const res = await client.query<{ is_confirmed: boolean }>(
          'select is_confirmed from users where id = $1 and tenant_id = $2',
          [authorId, tenantId],
        )
        return res.rows[0]?.is_confirmed ?? null
      })
      expect(authorConfirmed).toBe(false)

      const participantsBeforeRepeat = await readExternalParticipantsDb(messageId, tenantId)
      expect(participantsBeforeRepeat).toHaveLength(1)
      expect(participantsBeforeRepeat[0]).toMatchObject({ delivery_status: 'failed', sent_at: null })
      expect(participantsBeforeRepeat[0].delivery_error).toBeTruthy()

      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === subject)).toHaveLength(0)
      }

      // Deterministic repeat-release: re-running the release tick must produce no duplicate send or attempt.
      await runScheduledRelease(adminToken)
      await drainIntegrationQueue('messages-email')

      const afterRepeatRow = await readMessageConcurrencyRow(messageId)
      expect(afterRepeatRow).toMatchObject({
        status: 'sent',
        is_draft: false,
        scheduled_at: null,
        scheduled_release_attempts: 1,
      })
      expect(afterRepeatRow?.sent_at?.getTime()).toBe(firstSentAtMs)

      const participantsAfterRepeat = await readExternalParticipantsDb(messageId, tenantId)
      expect(participantsAfterRepeat).toHaveLength(1)
      expect(participantsAfterRepeat[0]).toMatchObject({ delivery_status: 'failed', sent_at: null })

      if (seedingAvailable) {
        const captured = await listCapturedSystemEmails(request, adminToken)
        expect(captured.filter((email) => email.metadata?.subject === subject)).toHaveLength(0)
      }
    } finally {
      await workerRef.current?.stop()
      await softDeleteMessages([messageId])
      await deleteUserIfExists(request, adminToken, authorId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
