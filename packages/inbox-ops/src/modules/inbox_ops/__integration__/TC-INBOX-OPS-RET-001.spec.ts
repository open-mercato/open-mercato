import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { InboxEmailStatus, InboxProposalStatus, ThreadMessage } from '../data/entities'
import {
  DEFAULT_INBOX_EMAILS_RETENTION_DAYS,
  INBOX_EMAILS_RETENTION_ENV_VAR,
  INBOX_OPS_MODULE_ID,
  INBOX_OPS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['inbox_ops'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const EMAIL_WINDOW_MS = DEFAULT_INBOX_EMAILS_RETENTION_DAYS * DAY_MS

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

type TenantFixture = {
  tenantId: string
  organizationId: string
  settingsId: string
}

interface EmailRowSnapshot {
  id: string
  message_id: string | null
  content_hash: string | null
  forwarded_by_address: string
  forwarded_by_name: string | null
  to_address: string
  subject: string
  reply_to: string | null
  in_reply_to: string | null
  references: string[] | null
  raw_text: string | null
  raw_html: string | null
  cleaned_text: string | null
  thread_messages: ThreadMessage[] | string | null
  detected_language: string | null
  attachment_ids: string[] | null
  status: string
  processing_error: string | null
  is_active: boolean
  metadata: Record<string, unknown> | null
  updated_at: Date | string
  deleted_at: Date | string | null
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(em: EntityManager, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const settingsId = randomUUID()
  const now = new Date()

  await em.execute(
    `insert into inbox_settings
      (id, inbox_address, is_active, working_language, organization_id, tenant_id, created_at, updated_at)
     values (?, ?, true, 'en', ?, ?, ?, ?)`,
    [
      settingsId,
      `tc-inbox-ops-ret-${label}-${settingsId.slice(0, 8)}@inbox-ret-fixture.invalid`,
      organizationId,
      tenantId,
      now,
      now,
    ],
  )

  return { tenantId, organizationId, settingsId }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from inbox_discrepancies where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from inbox_proposal_actions where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from inbox_proposals where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from inbox_emails where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from inbox_settings where tenant_id in (${placeholders})`, tenantIds)
}

async function insertEmail(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    status: InboxEmailStatus
    updatedAt: Date
    createdAt?: Date
    deletedAt?: Date | null
  },
): Promise<{ id: string; messageId: string; contentHash: string; metadata: Record<string, unknown> }> {
  const id = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  const messageId = `<msg-${id}@inbox-ret-fixture.invalid>`
  const contentHash = `sha256:${id.replace(/-/g, '')}`
  const metadata = { fixture: true, emailId: id }
  const threadMessages: ThreadMessage[] = [
    {
      messageId,
      from: { name: 'Buyer Fixture', email: 'buyer@inbox-ret-fixture.invalid' },
      to: [{ email: 'ops@inbox-ret-fixture.invalid' }],
      date: createdAt.toISOString(),
      body: `Thread body for ${id}`,
      contentType: 'text',
      isForwarded: true,
    },
  ]

  await em.execute(
    `insert into inbox_emails
      (id, message_id, content_hash, forwarded_by_address, forwarded_by_name, to_address,
       subject, reply_to, in_reply_to, "references", raw_text, raw_html, cleaned_text,
       thread_messages, detected_language, attachment_ids, received_at, status,
       processing_error, is_active, metadata, organization_id, tenant_id,
       created_at, updated_at, deleted_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?, ?, ?, true, ?::jsonb, ?, ?, ?, ?, ?)`,
    [
      id,
      messageId,
      contentHash,
      'forwarder@inbox-ret-fixture.invalid',
      'Forwarder Name',
      'ops@inbox-ret-fixture.invalid',
      `Subject ${id.slice(0, 8)}`,
      'replyto@inbox-ret-fixture.invalid',
      `<parent-${id}@inbox-ret-fixture.invalid>`,
      JSON.stringify([`<ref-${id}@inbox-ret-fixture.invalid>`]),
      `Raw text ${id}`,
      `<p>Raw HTML ${id}</p>`,
      `Cleaned text ${id}`,
      JSON.stringify(threadMessages),
      'en',
      JSON.stringify([randomUUID()]),
      createdAt,
      input.status,
      input.status === 'failed' ? 'Fixture failure' : null,
      JSON.stringify(metadata),
      input.organizationId,
      input.tenantId,
      createdAt,
      input.updatedAt,
      input.deletedAt ?? null,
    ],
  )

  return { id, messageId, contentHash, metadata }
}

async function insertProposal(
  em: EntityManager,
  input: {
    inboxEmailId: string
    tenantId: string
    organizationId: string
    status: InboxProposalStatus
    isActive?: boolean
    deletedAt?: Date | null
  },
): Promise<string> {
  const proposalId = randomUUID()
  const now = new Date()

  await em.execute(
    `insert into inbox_proposals
      (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete,
       is_active, metadata, organization_id, tenant_id, created_at, updated_at, deleted_at)
     values (?, ?, ?, '[{"name":"Buyer","email":"buyer@inbox-ret-fixture.invalid","role":"buyer"}]'::jsonb,
       '0.90', ?, false, ?, '{"fixture":true}'::jsonb, ?, ?, ?, ?, ?)`,
    [
      proposalId,
      input.inboxEmailId,
      `Proposal ${proposalId.slice(0, 8)}`,
      input.status,
      input.isActive ?? true,
      input.organizationId,
      input.tenantId,
      now,
      now,
      input.deletedAt ?? null,
    ],
  )

  return proposalId
}

async function readEmailRow(em: EntityManager, id: string): Promise<EmailRowSnapshot> {
  const rows = await em.execute<EmailRowSnapshot[]>(
    'select * from inbox_emails where id = ?',
    [id],
  )
  expect(rows).toHaveLength(1)
  return rows[0]!
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-inbox-ops-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-inbox-ops-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-INBOX-OPS-RET-001: operational inbox_ops email payload retention pruner', () => {
  test('clears raw content on aged processed/failed emails without open proposals across two tenants, keeps content_hash/metadata and active rows, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - EMAIL_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - EMAIL_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 120 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a')
      const tenantB = await createTenantFixture(seedEm, 'b')
      fixtures.push(tenantA, tenantB)

      const seedForTenant = async (fixture: TenantFixture) => {
        const oldProcessed = await insertEmail(seedEm, { ...fixture, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
        await insertProposal(seedEm, { ...fixture, inboxEmailId: oldProcessed.id, status: 'accepted' })

        const oldFailed = await insertEmail(seedEm, { ...fixture, status: 'failed', updatedAt: pastWindow, createdAt: veryOld })

        const youngProcessed = await insertEmail(seedEm, { ...fixture, status: 'processed', updatedAt: insideWindow, createdAt: veryOld })
        const oldReceived = await insertEmail(seedEm, { ...fixture, status: 'received', updatedAt: veryOld, createdAt: veryOld })
        const oldProcessing = await insertEmail(seedEm, { ...fixture, status: 'processing', updatedAt: veryOld, createdAt: veryOld })
        const oldNeedsReview = await insertEmail(seedEm, { ...fixture, status: 'needs_review', updatedAt: veryOld, createdAt: veryOld })

        const oldWithPending = await insertEmail(seedEm, { ...fixture, status: 'processed', updatedAt: veryOld, createdAt: veryOld })
        await insertProposal(seedEm, { ...fixture, inboxEmailId: oldWithPending.id, status: 'pending' })

        const oldWithPartial = await insertEmail(seedEm, { ...fixture, status: 'processed', updatedAt: veryOld, createdAt: veryOld })
        await insertProposal(seedEm, { ...fixture, inboxEmailId: oldWithPartial.id, status: 'partial' })

        return {
          cleared: [oldProcessed, oldFailed],
          preserved: [youngProcessed, oldReceived, oldProcessing, oldNeedsReview, oldWithPending, oldWithPartial],
        }
      }

      const seededA = await seedForTenant(tenantA)
      const seededB = await seedForTenant(tenantB)

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/inbox-ops/modules/inbox_ops/workers/retention-prune',
      )

      await withEnvVars(
        {
          [INBOX_EMAILS_RETENTION_ENV_VAR]: undefined,
        },
        async () => {
          const ctx = makeWorkerContext(container)

          // Cross-module payload isolation: non-inbox_ops module payload must be a no-op.
          await worker.default(makeWorkerJob({ module: 'auth' }), ctx)
          expect((await readEmailRow(getEm(container), seededA.cleared[0]!.id)).raw_text).not.toBeNull()

          // Run inbox_ops retention pruner.
          await worker.default(makeWorkerJob({ module: INBOX_OPS_MODULE_ID }), ctx)

          for (const seeded of [seededA, seededB]) {
            for (const item of seeded.cleared) {
              const row = await readEmailRow(getEm(container), item.id)
              expect(row.raw_text).toBeNull()
              expect(row.raw_html).toBeNull()
              expect(row.cleaned_text).toBeNull()
              expect(row.thread_messages).toBeNull()
              expect(row.content_hash).toBe(item.contentHash)
              expect(row.message_id).toBe(item.messageId)
              expect(row.metadata).toEqual(item.metadata)
            }
            for (const item of seeded.preserved) {
              const row = await readEmailRow(getEm(container), item.id)
              expect(row.raw_text).toBe(`Raw text ${item.id}`)
              expect(row.raw_html).toBe(`<p>Raw HTML ${item.id}</p>`)
              expect(row.cleaned_text).toBe(`Cleaned text ${item.id}`)
              expect(row.thread_messages).not.toBeNull()
              expect(row.content_hash).toBe(item.contentHash)
            }
          }

          // Second run changes nothing.
          const second = await worker.handleInboxOpsRetentionPruneJob(
            makeWorkerJob({
              module: INBOX_OPS_MODULE_ID,
              tenantId: null,
              organizationId: null,
              _idempotencyKey: `sched-inbox-ops-${randomUUID()}`,
            }),
            ctx,
            { logReport: false },
          )
          expect(second?.totalAffected).toBe(0)
        },
      )
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setting OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS=0 disables clearing across both tenants', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'opt-a')
      const tenantB = await createTenantFixture(seedEm, 'opt-b')
      fixtures.push(tenantA, tenantB)

      const emailA = await insertEmail(seedEm, { ...tenantA, status: 'processed', updatedAt: veryOld })
      const emailB = await insertEmail(seedEm, { ...tenantB, status: 'failed', updatedAt: veryOld })

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/inbox-ops/modules/inbox_ops/workers/retention-prune',
      )

      await withEnvVars({ [INBOX_EMAILS_RETENTION_ENV_VAR]: '0' }, async () => {
        const ctx = makeWorkerContext(container)
        await worker.default(makeWorkerJob({ module: INBOX_OPS_MODULE_ID }), ctx)

        for (const item of [emailA, emailB]) {
          const row = await readEmailRow(getEm(container), item.id)
          expect(row.raw_text).toBe(`Raw text ${item.id}`)
          expect(row.raw_html).toBe(`<p>Raw HTML ${item.id}</p>`)
          expect(row.cleaned_text).toBe(`Cleaned text ${item.id}`)
          expect(row.thread_messages).not.toBeNull()
        }
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('bounded batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 5 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'batch-a')
      const tenantB = await createTenantFixture(seedEm, 'batch-b')
      fixtures.push(tenantA, tenantB)

      const eligibleIds: string[] = []
      for (let i = 0; i < 3; i += 1) {
        eligibleIds.push((await insertEmail(seedEm, { ...tenantA, status: 'processed', updatedAt: oldAt })).id)
      }
      for (let i = 0; i < 2; i += 1) {
        eligibleIds.push((await insertEmail(seedEm, { ...tenantB, status: 'failed', updatedAt: oldAt })).id)
      }

      const keptFresh = await insertEmail(seedEm, { ...tenantB, status: 'processed', updatedAt: freshAt })
      const keptPending = await insertEmail(seedEm, { ...tenantA, status: 'processed', updatedAt: oldAt })
      await insertProposal(seedEm, { ...tenantA, inboxEmailId: keptPending.id, status: 'pending' })

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/inbox-ops/modules/inbox_ops/workers/retention-prune',
      )

      await withEnvVars({ [INBOX_EMAILS_RETENTION_ENV_VAR]: '90' }, async () => {
        const ctx = makeWorkerContext(container)
        const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
            queued.push({ payload, options })
          },
        }

        const first = await worker.handleInboxOpsRetentionPruneJob(
          makeWorkerJob({ module: INBOX_OPS_MODULE_ID }),
          ctx,
          { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
        )
        expect(first?.hasMore).toBe(true)
        expect(first?.continuationQueued).toBe(true)
        expect(queued).toEqual([
          {
            payload: { module: INBOX_OPS_MODULE_ID },
            options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${INBOX_OPS_MODULE_ID}` } },
          },
        ])

        let rounds = 1
        while (queued.length > 0 && rounds < 15) {
          const next = queued.shift()!
          rounds += 1
          await worker.handleInboxOpsRetentionPruneJob(
            makeWorkerJob(next.payload),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
          )
        }

        expect(queued).toHaveLength(0)
        for (const id of eligibleIds) {
          const row = await readEmailRow(getEm(container), id)
          expect(row.raw_text).toBeNull()
          expect(row.raw_html).toBeNull()
          expect(row.cleaned_text).toBeNull()
          expect(row.thread_messages).toBeNull()
        }
        for (const kept of [keptFresh, keptPending]) {
          const row = await readEmailRow(getEm(container), kept.id)
          expect(row.raw_text).not.toBeNull()
        }
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for inbox_ops and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(INBOX_OPS_RETENTION_SCHEDULE_KEY)

    type ScheduleRow = {
      id: string
      scope_type: string
      schedule_type: string
      schedule_value: string
      timezone: string
      target_queue: string | null
      target_payload: Record<string, unknown> | null
      source_module: string | null
      is_enabled: boolean
    }

    const beforeRows = await getEm(container).execute<ScheduleRow[]>(
      `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
         from scheduled_jobs where id = ?`,
      [scheduleId],
    )
    const previous = beforeRows[0]

    try {
      const inboxOpsSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/inbox-ops/modules/inbox_ops/setup',
      )

      const seedCtx1 = {
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await inboxOpsSetup.setup.seedDefaults?.(seedCtx1)

      const [registered] = await getEm(container).execute<ScheduleRow[]>(
        `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
           from scheduled_jobs where id = ?`,
        [scheduleId],
      )

      expect(registered).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: INBOX_OPS_MODULE_ID },
        source_module: INBOX_OPS_MODULE_ID,
      })

      // Simulate administrator disabling the schedule.
      await getEm(container).execute(
        'update scheduled_jobs set is_enabled = false where id = ?',
        [scheduleId],
      )

      const seedCtx2 = {
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await inboxOpsSetup.setup.seedDefaults?.(seedCtx2)

      const [afterRerun] = await getEm(container).execute<Array<{ id: string; is_enabled: boolean }>>(
        'select id, is_enabled from scheduled_jobs where id = ?',
        [scheduleId],
      )
      expect(afterRerun?.is_enabled).toBe(false)
    } finally {
      const cleanupEm = getEm(container)
      if (previous) {
        await cleanupEm.execute(
          'update scheduled_jobs set is_enabled = ? where id = ?',
          [previous.is_enabled, scheduleId],
        )
      } else {
        await cleanupEm.execute('delete from scheduled_jobs where id = ?', [scheduleId])
      }
    }
  })
})
