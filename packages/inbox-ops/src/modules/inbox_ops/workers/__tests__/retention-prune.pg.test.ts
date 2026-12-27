/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  InboxDiscrepancy,
  InboxEmail,
  InboxProposal,
  InboxProposalAction,
  InboxSettings,
  type InboxEmailStatus,
  type InboxProposalStatus,
  type ThreadMessage,
} from '../../data/entities'
import {
  DEFAULT_INBOX_EMAILS_RETENTION_DAYS,
  INBOX_EMAILS_RETENTION_ENV_VAR,
  INBOX_OPS_MODULE_ID,
  INBOX_OPS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import {
  INBOX_OPS_RETENTION_INDEXES,
  Migration20261214234500_inbox_ops_retention_indexes,
} from '../../migrations/Migration20261214234500_inbox_ops_retention_indexes'
import { recalculateProposalStatus } from '../../lib/executionEngine'
import { setup as inboxOpsSetup } from '../../setup'
import inboxOpsRetentionHandle, { handleInboxOpsRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const EMAIL_WINDOW_MS = DEFAULT_INBOX_EMAILS_RETENTION_DAYS * DAY_MS

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `pg-inbox-ops-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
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
  received_at: Date | string
  status: string
  processing_error: string | null
  is_active: boolean
  metadata: Record<string, unknown> | null
  organization_id: string
  tenant_id: string
  created_at: Date | string
  updated_at: Date | string
  deleted_at: Date | string | null
}

describeWithPostgres('TC-INBOX-OPS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    inboxEmails: process.env[INBOX_EMAILS_RETENTION_ENV_VAR],
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeContext() {
    return {
      jobId: `pg-inbox-ops-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedTenantSettings(label: string) {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const settingsId = randomUUID()
    const now = new Date()

    await fork().execute(
      `insert into inbox_settings
        (id, inbox_address, is_active, working_language, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, true, 'en', ?, ?, ?, ?)`,
      [
        settingsId,
        `ops-${label}-${settingsId.slice(0, 8)}@inbox-ret-fixture.invalid`,
        organizationId,
        tenantId,
        now,
        now,
      ],
    )

    return { tenantId, organizationId, settingsId }
  }

  async function insertEmail(input: {
    tenantId: string
    organizationId: string
    status: InboxEmailStatus
    updatedAt: Date
    createdAt?: Date
    deletedAt?: Date | null
    rawText?: string | null
    rawHtml?: string | null
    cleanedText?: string | null
    threadMessages?: ThreadMessage[] | string | null
    processingError?: string | null
  }): Promise<{
    id: string
    messageId: string
    contentHash: string
    attachmentIds: string[]
    metadata: Record<string, unknown>
    references: string[]
  }> {
    const id = randomUUID()
    const createdAt = input.createdAt ?? input.updatedAt
    const messageId = `<msg-${id}@inbox-ret-fixture.invalid>`
    const contentHash = `sha256:${id.replace(/-/g, '')}`
    const attachmentIds = [randomUUID()]
    const references = [`<parent-${id}@inbox-ret-fixture.invalid>`]
    const metadata = { source: 'fixture', correlationId: id }

    const rawText = input.rawText !== undefined ? input.rawText : `Raw email body for ${id}`
    const rawHtml = input.rawHtml !== undefined ? input.rawHtml : `<p>Raw HTML for ${id}</p>`
    const cleanedText = input.cleanedText !== undefined ? input.cleanedText : `Cleaned text for ${id}`
    const threadMessages = input.threadMessages !== undefined
      ? input.threadMessages
      : [
          {
            messageId,
            from: { name: 'Buyer Fixture', email: 'buyer@inbox-ret-fixture.invalid' },
            to: [{ email: 'ops@inbox-ret-fixture.invalid' }],
            date: createdAt.toISOString(),
            body: `Thread body for ${id}`,
            contentType: 'text',
            isForwarded: true,
          } satisfies ThreadMessage,
        ]

    await fork().execute(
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
        `Subject for ${id.slice(0, 8)}`,
        'replyto@inbox-ret-fixture.invalid',
        `<in-reply-${id}@inbox-ret-fixture.invalid>`,
        JSON.stringify(references),
        rawText,
        rawHtml,
        cleanedText,
        threadMessages === null ? null : JSON.stringify(threadMessages),
        'en',
        JSON.stringify(attachmentIds),
        createdAt,
        input.status,
        input.processingError ?? (input.status === 'failed' ? 'Fixture extraction error' : null),
        JSON.stringify(metadata),
        input.organizationId,
        input.tenantId,
        createdAt,
        input.updatedAt,
        input.deletedAt ?? null,
      ],
    )

    return { id, messageId, contentHash, attachmentIds, metadata, references }
  }

  async function insertProposal(input: {
    inboxEmailId: string
    tenantId: string
    organizationId: string
    status: InboxProposalStatus
    isActive?: boolean
    deletedAt?: Date | null
    withActionAndDiscrepancy?: boolean
  }): Promise<{ proposalId: string; actionId?: string; discrepancyId?: string }> {
    const proposalId = randomUUID()
    const now = new Date()

    await fork().execute(
      `insert into inbox_proposals
        (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete,
         is_active, metadata, organization_id, tenant_id, created_at, updated_at, deleted_at)
       values (?, ?, ?, '[{"name":"Buyer","email":"buyer@inbox-ret-fixture.invalid","role":"buyer"}]'::jsonb,
         '0.92', ?, false, ?, '{"fixture":true}'::jsonb, ?, ?, ?, ?, ?)`,
      [
        proposalId,
        input.inboxEmailId,
        `Proposal summary ${proposalId.slice(0, 8)}`,
        input.status,
        input.isActive ?? true,
        input.organizationId,
        input.tenantId,
        now,
        now,
        input.deletedAt ?? null,
      ],
    )

    if (!input.withActionAndDiscrepancy) {
      return { proposalId }
    }

    const actionId = randomUUID()
    await fork().execute(
      `insert into inbox_proposal_actions
        (id, proposal_id, sort_order, action_type, description, payload, status, confidence,
         is_active, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 0, 'create_order', 'Create order', '{"orderRef":"PO-1"}'::jsonb, 'executed', '0.95',
         true, ?, ?, ?, ?)`,
      [actionId, proposalId, input.organizationId, input.tenantId, now, now],
    )

    const discrepancyId = randomUUID()
    await fork().execute(
      `insert into inbox_discrepancies
        (id, proposal_id, action_id, type, severity, description, resolved,
         organization_id, tenant_id, created_at, updated_at)
       values (?, ?, ?, 'price_mismatch', 'warning', 'Minor mismatch', true, ?, ?, ?, ?)`,
      [discrepancyId, proposalId, actionId, input.organizationId, input.tenantId, now, now],
    )

    return { proposalId, actionId, discrepancyId }
  }

  async function readEmailRow(id: string): Promise<EmailRowSnapshot> {
    const rows = await fork().execute<EmailRowSnapshot[]>(
      'select * from inbox_emails where id = ?',
      [id],
    )
    expect(rows).toHaveLength(1)
    return rows[0]!
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'inbox_ops_ret_pg_test',
        POSTGRES_USER: 'inbox_ops_ret_pg_test',
        POSTGRES_PASSWORD: 'inbox_ops_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'inbox_ops_ret_pg_test',
      user: 'inbox_ops_ret_pg_test',
      password: 'inbox_ops_ret_pg_test',
      entities: [
        InboxSettings,
        InboxEmail,
        InboxProposal,
        InboxProposalAction,
        InboxDiscrepancy,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[INBOX_EMAILS_RETENTION_ENV_VAR]
    await fork().execute('truncate table inbox_discrepancies, inbox_proposal_actions, inbox_proposals, inbox_emails, inbox_settings')
  })

  afterAll(async () => {
    if (savedEnv.inboxEmails === undefined) delete process.env[INBOX_EMAILS_RETENTION_ENV_VAR]
    else process.env[INBOX_EMAILS_RETENTION_ENV_VAR] = savedEnv.inboxEmails

    if (orm) await orm.close(true)
    if (postgres) await postgres.stop()
  })

  it('starts retention at review closure for dismissed, mixed and low-confidence mail', async () => {
    const { tenantId, organizationId } = await seedTenantSettings('review')
    const scope = { tenantId, organizationId }
    const old = new Date(Date.now() - EMAIL_WINDOW_MS - HOUR_MS)
    const emailIds: string[] = []
    for (const outcome of ['dismissed', 'mixed', 'accepted'] as const) {
      const email = await insertEmail({ ...scope, status: 'needs_review', updatedAt: old })
      const { proposalId } = await insertProposal({
        ...scope, inboxEmailId: email.id, status: 'pending', withActionAndDiscrepancy: outcome !== 'dismissed',
      })
      if (outcome === 'mixed') {
        await fork().execute(
          `insert into inbox_proposal_actions
            (id, proposal_id, sort_order, action_type, description, payload, status, confidence,
             is_active, organization_id, tenant_id, created_at, updated_at)
           values (?, ?, 1, 'draft_reply', 'Reply', '{}'::jsonb, 'rejected', '0.5', true, ?, ?, now(), now())`,
          [randomUUID(), proposalId, organizationId, tenantId],
        )
      }
      await recalculateProposalStatus(fork(), proposalId, scope, randomUUID(), outcome === 'dismissed')
      const proposal = await fork().findOneOrFail(InboxProposal, { id: proposalId })
      expect(proposal.status).toBe(outcome === 'dismissed' ? 'rejected' : outcome === 'mixed' ? 'partial' : 'accepted')
      expect(proposal.reviewedAt).toBeInstanceOf(Date)
      emailIds.push(email.id)
    }
    const prune = () => handleInboxOpsRetentionPruneJob(makeJob({ module: INBOX_OPS_MODULE_ID }), makeContext(), { logReport: false })
    await prune()
    for (const id of emailIds) {
      const row = await readEmailRow(id)
      expect(row.status).toBe('processed')
      expect(row.raw_text).not.toBeNull()
      await fork().execute('update inbox_emails set updated_at = ? where id = ?', [old, id])
    }
    await prune()
    for (const id of emailIds) expect((await readEmailRow(id)).raw_text).toBeNull()
  })

  it('clears raw payloads on eligible aged terminal emails across two tenants, preserves active/open/young rows and metadata, and is idempotent', async () => {
    const now = Date.now()
    const pastWindow = new Date(now - EMAIL_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - EMAIL_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 120 * DAY_MS)

    const tenantA = await seedTenantSettings('a')
    const tenantB = await seedTenantSettings('b')

    const seedForTenant = async (scope: { tenantId: string; organizationId: string }) => {
      // Eligible rows -> must be cleared (row + metadata kept)
      const oldProcessedNoProposal = await insertEmail({ ...scope, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
      const oldProcessedAccepted = await insertEmail({ ...scope, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
      const acceptedProposal = await insertProposal({
        ...scope,
        inboxEmailId: oldProcessedAccepted.id,
        status: 'accepted',
        withActionAndDiscrepancy: true,
      })

      const oldProcessedRejected = await insertEmail({ ...scope, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
      await insertProposal({ ...scope, inboxEmailId: oldProcessedRejected.id, status: 'rejected' })

      const oldProcessedSoftDeletedPending = await insertEmail({ ...scope, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
      await insertProposal({
        ...scope,
        inboxEmailId: oldProcessedSoftDeletedPending.id,
        status: 'pending',
        deletedAt: pastWindow,
      })

      const oldProcessedInactivePartial = await insertEmail({ ...scope, status: 'processed', updatedAt: pastWindow, createdAt: veryOld })
      await insertProposal({
        ...scope,
        inboxEmailId: oldProcessedInactivePartial.id,
        status: 'partial',
        isActive: false,
      })

      const oldFailedNoProposal = await insertEmail({ ...scope, status: 'failed', updatedAt: pastWindow, createdAt: veryOld })

      const oldSoftDeletedEmail = await insertEmail({
        ...scope,
        status: 'processed',
        updatedAt: pastWindow,
        createdAt: veryOld,
        deletedAt: pastWindow,
      })

      // Only one of the 4 fields populated (encrypted-style string in thread_messages) -> must still clear
      const oldSingleColumnEncrypted = await insertEmail({
        ...scope,
        status: 'processed',
        updatedAt: pastWindow,
        createdAt: veryOld,
        rawText: null,
        rawHtml: null,
        cleanedText: null,
        threadMessages: 'v1:encrypted-ciphertext-payload-without-decryption',
      })

      // Ineligible rows -> must retain all 4 content columns untouched
      const youngProcessed = await insertEmail({ ...scope, status: 'processed', updatedAt: insideWindow, createdAt: veryOld })
      const youngFailed = await insertEmail({ ...scope, status: 'failed', updatedAt: insideWindow, createdAt: veryOld })
      const oldReceived = await insertEmail({ ...scope, status: 'received', updatedAt: veryOld, createdAt: veryOld })
      const oldProcessing = await insertEmail({ ...scope, status: 'processing', updatedAt: veryOld, createdAt: veryOld })
      const oldNeedsReview = await insertEmail({ ...scope, status: 'needs_review', updatedAt: veryOld, createdAt: veryOld })

      const oldProcessedPending = await insertEmail({ ...scope, status: 'processed', updatedAt: veryOld, createdAt: veryOld })
      await insertProposal({ ...scope, inboxEmailId: oldProcessedPending.id, status: 'pending' })

      const oldProcessedPartial = await insertEmail({ ...scope, status: 'processed', updatedAt: veryOld, createdAt: veryOld })
      await insertProposal({ ...scope, inboxEmailId: oldProcessedPartial.id, status: 'partial' })

      const oldFailedPending = await insertEmail({ ...scope, status: 'failed', updatedAt: veryOld, createdAt: veryOld })
      await insertProposal({ ...scope, inboxEmailId: oldFailedPending.id, status: 'pending' })

      // Mixed proposals: one accepted + one active pending -> must stay preserved
      const oldProcessedMixed = await insertEmail({ ...scope, status: 'processed', updatedAt: veryOld, createdAt: veryOld })
      await insertProposal({ ...scope, inboxEmailId: oldProcessedMixed.id, status: 'accepted' })
      await insertProposal({ ...scope, inboxEmailId: oldProcessedMixed.id, status: 'pending' })

      return {
        cleared: [
          oldProcessedNoProposal,
          oldProcessedAccepted,
          oldProcessedRejected,
          oldProcessedSoftDeletedPending,
          oldProcessedInactivePartial,
          oldFailedNoProposal,
          oldSoftDeletedEmail,
          oldSingleColumnEncrypted,
        ],
        preserved: [
          youngProcessed,
          youngFailed,
          oldReceived,
          oldProcessing,
          oldNeedsReview,
          oldProcessedPending,
          oldProcessedPartial,
          oldFailedPending,
          oldProcessedMixed,
        ],
        acceptedProposal,
        oldProcessedAccepted,
        oldSoftDeletedEmail,
      }
    }

    const seededA = await seedForTenant(tenantA)
    const seededB = await seedForTenant(tenantB)
    const ctx = makeContext()

    // Cross-module payload isolation: non-inbox_ops module payload must be a no-op.
    const ignored = await handleInboxOpsRetentionPruneJob(makeJob({ module: 'auth' }), ctx, { logReport: false })
    expect(ignored).toBeNull()
    expect((await readEmailRow(seededA.cleared[0]!.id)).raw_text).not.toBeNull()

    // First real run clears eligible rows in both tenants.
    const firstRun = await handleInboxOpsRetentionPruneJob(
      makeJob({ module: INBOX_OPS_MODULE_ID }),
      ctx,
      { logReport: false },
    )
    expect(firstRun?.totalAffected).toBe(seededA.cleared.length + seededB.cleared.length)
    expect(firstRun?.errors).toEqual([])
    expect(firstRun?.results[0]).toMatchObject({
      table: 'inbox_emails',
      action: 'clear',
      windowDays: DEFAULT_INBOX_EMAILS_RETENTION_DAYS,
      disabled: false,
      affected: seededA.cleared.length + seededB.cleared.length,
    })

    for (const seeded of [seededA, seededB]) {
      for (const item of seeded.cleared) {
        const row = await readEmailRow(item.id)
        expect(row.raw_text).toBeNull()
        expect(row.raw_html).toBeNull()
        expect(row.cleaned_text).toBeNull()
        expect(row.thread_messages).toBeNull()

        // Deduplication keys, relationship metadata, headers, and unrelated fields stay intact.
        expect(row.message_id).toBe(item.messageId)
        expect(row.content_hash).toBe(item.contentHash)
        expect(row.forwarded_by_address).toBe('forwarder@inbox-ret-fixture.invalid')
        expect(row.forwarded_by_name).toBe('Forwarder Name')
        expect(row.to_address).toBe('ops@inbox-ret-fixture.invalid')
        expect(row.subject).toBe(`Subject for ${item.id.slice(0, 8)}`)
        expect(row.reply_to).toBe('replyto@inbox-ret-fixture.invalid')
        expect(row.in_reply_to).toBe(`<in-reply-${item.id}@inbox-ret-fixture.invalid>`)
        expect(row.references).toEqual(item.references)
        expect(row.detected_language).toBe('en')
        expect(row.attachment_ids).toEqual(item.attachmentIds)
        expect(row.metadata).toEqual(item.metadata)
        expect(row.is_active).toBe(true)
        expect(new Date(row.updated_at).getTime()).toBe(pastWindow.getTime())
      }

      // Soft-deleted email retains its deleted_at marker.
      const softDeletedRow = await readEmailRow(seeded.oldSoftDeletedEmail.id)
      expect(softDeletedRow.deleted_at).not.toBeNull()
      expect(new Date(softDeletedRow.deleted_at!).getTime()).toBe(pastWindow.getTime())

      // Related proposals, actions, and discrepancies remain untouched.
      const [proposalCount] = await fork().execute<Array<{ count: string }>>(
        'select count(*)::text as count from inbox_proposals where id = ?',
        [seeded.acceptedProposal.proposalId],
      )
      const [actionCount] = await fork().execute<Array<{ count: string }>>(
        'select count(*)::text as count from inbox_proposal_actions where id = ?',
        [seeded.acceptedProposal.actionId],
      )
      const [discrepancyCount] = await fork().execute<Array<{ count: string }>>(
        'select count(*)::text as count from inbox_discrepancies where id = ?',
        [seeded.acceptedProposal.discrepancyId],
      )
      expect(Number(proposalCount?.count)).toBe(1)
      expect(Number(actionCount?.count)).toBe(1)
      expect(Number(discrepancyCount?.count)).toBe(1)

      // Ineligible rows keep all 4 payload columns intact.
      for (const item of seeded.preserved) {
        const row = await readEmailRow(item.id)
        expect(row.raw_text).toBe(`Raw email body for ${item.id}`)
        expect(row.raw_html).toBe(`<p>Raw HTML for ${item.id}</p>`)
        expect(row.cleaned_text).toBe(`Cleaned text for ${item.id}`)
        expect(Array.isArray(row.thread_messages)).toBe(true)
        expect(row.content_hash).toBe(item.contentHash)
      }
    }

    // Second run (with scheduler envelope fields) is a strict no-op.
    const secondRun = await handleInboxOpsRetentionPruneJob(
      makeJob({
        module: INBOX_OPS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `sched-inbox-ops-${randomUUID()}`,
      }),
      ctx,
      { logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.hasMore).toBe(false)

    // Default worker export also runs cleanly end-to-end.
    await expect(inboxOpsRetentionHandle(makeJob({ module: INBOX_OPS_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })

  it('disables clearing across both tenants when OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS=0', async () => {
    const veryOld = new Date(Date.now() - 180 * DAY_MS)
    const tenantA = await seedTenantSettings('opt-a')
    const tenantB = await seedTenantSettings('opt-b')

    const emailA = await insertEmail({ ...tenantA, status: 'processed', updatedAt: veryOld })
    const emailB = await insertEmail({ ...tenantB, status: 'failed', updatedAt: veryOld })

    process.env[INBOX_EMAILS_RETENTION_ENV_VAR] = '0'

    const result = await handleInboxOpsRetentionPruneJob(
      makeJob({ module: INBOX_OPS_MODULE_ID }),
      makeContext(),
      { logReport: false },
    )

    expect(result?.totalAffected).toBe(0)
    expect(result?.results[0]).toMatchObject({
      table: 'inbox_emails',
      action: 'clear',
      windowDays: null,
      disabled: true,
      affected: 0,
    })

    for (const email of [emailA, emailB]) {
      const row = await readEmailRow(email.id)
      expect(row.raw_text).toBe(`Raw email body for ${email.id}`)
      expect(row.raw_html).toBe(`<p>Raw HTML for ${email.id}</p>`)
      expect(row.cleaned_text).toBe(`Cleaned text for ${email.id}`)
      expect(row.thread_messages).not.toBeNull()
    }
  })

  it('honors a positive custom OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS window across both tenants', async () => {
    const now = Date.now()
    const tenDaysAgo = new Date(now - 10 * DAY_MS)
    const fiveDaysAgo = new Date(now - 5 * DAY_MS)

    const tenantA = await seedTenantSettings('custom-a')
    const tenantB = await seedTenantSettings('custom-b')

    const oldA = await insertEmail({ ...tenantA, status: 'processed', updatedAt: tenDaysAgo })
    const youngA = await insertEmail({ ...tenantA, status: 'processed', updatedAt: fiveDaysAgo })
    const oldB = await insertEmail({ ...tenantB, status: 'failed', updatedAt: tenDaysAgo })
    const youngB = await insertEmail({ ...tenantB, status: 'failed', updatedAt: fiveDaysAgo })

    process.env[INBOX_EMAILS_RETENTION_ENV_VAR] = '7'

    const result = await handleInboxOpsRetentionPruneJob(
      makeJob({ module: INBOX_OPS_MODULE_ID }),
      makeContext(),
      { logReport: false },
    )

    expect(result?.totalAffected).toBe(2)
    expect(result?.results[0]?.windowDays).toBe(7)

    for (const cleared of [oldA, oldB]) {
      const row = await readEmailRow(cleared.id)
      expect(row.raw_text).toBeNull()
      expect(row.raw_html).toBeNull()
      expect(row.cleaned_text).toBeNull()
      expect(row.thread_messages).toBeNull()
      expect(row.content_hash).toBe(cleared.contentHash)
    }
    for (const kept of [youngA, youngB]) {
      const row = await readEmailRow(kept.id)
      expect(row.raw_text).not.toBeNull()
      expect(row.raw_html).not.toBeNull()
      expect(row.cleaned_text).not.toBeNull()
      expect(row.thread_messages).not.toBeNull()
    }
  })

  it('bounded batching drains across coalesced continuation payloads', async () => {
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 5 * DAY_MS)

    const tenantA = await seedTenantSettings('batch-a')
    const tenantB = await seedTenantSettings('batch-b')

    const eligibleIds: string[] = []
    for (let i = 0; i < 3; i += 1) {
      eligibleIds.push((await insertEmail({ ...tenantA, status: 'processed', updatedAt: oldAt })).id)
    }
    for (let i = 0; i < 2; i += 1) {
      eligibleIds.push((await insertEmail({ ...tenantB, status: 'failed', updatedAt: oldAt })).id)
    }

    const keptActive = await insertEmail({ ...tenantA, status: 'processing', updatedAt: oldAt })
    const keptFresh = await insertEmail({ ...tenantB, status: 'processed', updatedAt: freshAt })
    const keptPending = await insertEmail({ ...tenantA, status: 'processed', updatedAt: oldAt })
    await insertProposal({ ...tenantA, inboxEmailId: keptPending.id, status: 'pending' })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handleInboxOpsRetentionPruneJob(
      makeJob({ module: INBOX_OPS_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(2)
    expect(queued).toEqual([
      {
        payload: { module: INBOX_OPS_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${INBOX_OPS_MODULE_ID}` } },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handleInboxOpsRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    for (const id of eligibleIds) {
      const row = await readEmailRow(id)
      expect(row.raw_text).toBeNull()
      expect(row.raw_html).toBeNull()
      expect(row.cleaned_text).toBeNull()
      expect(row.thread_messages).toBeNull()
    }
    for (const kept of [keptActive, keptFresh, keptPending]) {
      const row = await readEmailRow(kept.id)
      expect(row.raw_text).not.toBeNull()
      expect(row.raw_html).not.toBeNull()
      expect(row.cleaned_text).not.toBeNull()
      expect(row.thread_messages).not.toBeNull()
    }
  })

  it('applies and rolls back the concurrent non-transactional partial index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214234500_inbox_ops_retention_indexes.prototype,
    ) as Migration20261214234500_inbox_ops_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(Migration20261214234500_inbox_ops_retention_indexes, 'up')
    const downSql = collectMigrationSql(Migration20261214234500_inbox_ops_retention_indexes, 'down')
    const expectedIndexes = INBOX_OPS_RETENTION_INDEXES.map((entry) => entry.name)

    // Re-running up() on top of orm.schema.create() proves drop-first retry safety.
    for (const sql of upSql) {
      await fork().execute(sql)
    }

    const presentAfterUp = await fork().execute<Array<{ indexname: string; indisvalid: boolean }>>(
      `select i.indexname, pg_idx.indisvalid
         from pg_indexes i
         join pg_class c on c.relname = i.indexname
         join pg_index pg_idx on pg_idx.indexrelid = c.oid
        where i.schemaname = 'public'
          and i.indexname in (${expectedIndexes.map(() => '?').join(', ')})
        order by i.indexname asc`,
      expectedIndexes,
    )
    expect(presentAfterUp.map((r) => r.indexname)).toEqual([...expectedIndexes].sort())
    expect(presentAfterUp.every((r) => r.indisvalid)).toBe(true)

    // Roll back with down(), verify index is removed, then restore with up().
    for (const sql of downSql) {
      await fork().execute(sql)
    }
    const presentAfterDown = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterDown).toEqual([])

    for (const sql of upSql) {
      await fork().execute(sql)
    }
    const presentAfterRestore = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterRestore).toHaveLength(expectedIndexes.length)
  })

  it('registers the system schedule idempotently from inbox_ops setup without re-enabling disabled schedules', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected resolve(${name})`)
        return {
          register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
            const existing = schedules.get(reg.id)
            const isEnabled = reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true)
            schedules.set(reg.id, { ...reg, isEnabled })
          },
        }
      },
    }

    await inboxOpsSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(INBOX_OPS_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: INBOX_OPS_MODULE_ID },
      sourceModule: INBOX_OPS_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await inboxOpsSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
