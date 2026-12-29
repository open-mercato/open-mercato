import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR,
  CHANNEL_INGEST_DEAD_LETTERS_TABLE,
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
  DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS,
  DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS,
  MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR,
  MESSAGE_CHANNEL_LINKS_TABLE,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['communication_channels'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const DEAD_LETTER_WINDOW_MS = DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS * DAY_MS
const LINK_WINDOW_MS = DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS * DAY_MS

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      const { installNextSubpathResolveHook } = await importFromAppRuntime<
        typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
      installNextSubpathResolveHook()
      const [{ bootstrapFromAppRoot }, { createRequestContainer: createRuntimeContainer }] =
        await Promise.all([
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
            '@open-mercato/shared/lib/bootstrap/dynamicLoader',
          ),
          importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
            '@open-mercato/shared/lib/di/container',
          ),
        ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRuntimeContainer)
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
  channelId: string
  folderCursorId: string
  externalConversationId: string
  externalMessageId: string
  threadMappingId: string
  threadTokenId: string
  reactionId: string
  systemEmailDeliveryId: string
}

type LinkSnapshot = {
  id: string
  direction: string
  delivery_status: string
  channel_payload: Record<string, unknown> | null
  channel_metadata: Record<string, unknown> | null
  interactive_state: Record<string, unknown> | null
  channel_content_type: string | null
  external_message_id: string | null
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function createTenantFixture(
  em: EntityManager,
  label: string,
  createdAt: Date,
): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const channelId = randomUUID()
  const folderCursorId = randomUUID()
  const externalConversationId = randomUUID()
  const externalMessageId = randomUUID()
  const threadMappingId = randomUUID()
  const threadTokenId = randomUUID()
  const reactionId = randomUUID()
  const systemEmailDeliveryId = randomUUID()
  const messageThreadId = randomUUID()
  const reactionMessageId = randomUUID()

  await em.execute(
    `insert into communication_channels
      (id, provider_key, channel_type, display_name, external_identifier, is_active, is_primary,
       visibility, status, channel_state, tenant_id, organization_id, created_at, updated_at)
     values (?, 'fixture_email', 'email', ?, ?, true, false,
       'shared', 'connected', '{"historyId":"12345"}'::jsonb, ?, ?, ?, ?)`,
    [
      channelId,
      `tc-comm-channels-ret-${label}-${channelId.slice(0, 8)}`,
      `mailbox-${label}-${channelId.slice(0, 8)}@fixture.invalid`,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into communication_channel_folder_cursors
      (id, channel_id, folder_id, cursor, version, updated_at)
     values (?, ?, 'INBOX', 'uidvalidity:1:uidnext:42', ?, ?)`,
    [folderCursorId, channelId, randomUUID(), createdAt],
  )

  await em.execute(
    `insert into external_conversations
      (id, channel_id, external_conversation_id, subject, tenant_id, organization_id, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      externalConversationId,
      channelId,
      `ext-conv-${label}-${externalConversationId.slice(0, 8)}`,
      `Fixture subject ${label}`,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into external_messages
      (id, channel_id, conversation_id, external_message_id, direction, sender_identifier,
       tenant_id, organization_id, created_at)
     values (?, ?, ?, ?, 'inbound', ?, ?, ?, ?)`,
    [
      externalMessageId,
      channelId,
      externalConversationId,
      `ext-msg-${label}-${externalMessageId.slice(0, 8)}`,
      `sender-${label}@fixture.invalid`,
      tenantId,
      organizationId,
      createdAt,
    ],
  )

  await em.execute(
    `insert into channel_thread_mappings
      (id, external_conversation_id, message_thread_id, channel_id, provider_key,
       external_thread_ref, tenant_id, organization_id, created_at, updated_at)
     values (?, ?, ?, ?, 'fixture_email', ?, ?, ?, ?, ?)`,
    [
      threadMappingId,
      externalConversationId,
      messageThreadId,
      channelId,
      `thread-ref-${label}`,
      tenantId,
      organizationId,
      createdAt,
      createdAt,
    ],
  )

  await em.execute(
    `insert into channel_thread_tokens
      (id, tenant_id, organization_id, message_thread_id, token, created_at)
     values (?, ?, ?, ?, ?, ?)`,
    [
      threadTokenId,
      tenantId,
      organizationId,
      messageThreadId,
      `om_fixture_${label}_${threadTokenId.slice(0, 8)}`,
      createdAt,
    ],
  )

  await em.execute(
    `insert into message_reactions
      (id, message_id, emoji, reacted_by_external_id, provider_key, tenant_id, organization_id, created_at)
     values (?, ?, 'thumbsup', ?, 'fixture_email', ?, ?, ?)`,
    [
      reactionId,
      reactionMessageId,
      `ext-actor-${label}`,
      tenantId,
      organizationId,
      createdAt,
    ],
  )

  await em.execute(
    `insert into system_email_deliveries
      (id, tenant_id, organization_id, status, attempts, from_address, from_is_instance_default,
       provider_key, created_at, updated_at)
     values (?, ?, ?, 'pending', 1, 'noreply@fixture.invalid', false, 'fixture_email', ?, ?)`,
    [systemEmailDeliveryId, tenantId, organizationId, createdAt, createdAt],
  )

  return {
    tenantId,
    organizationId,
    channelId,
    folderCursorId,
    externalConversationId,
    externalMessageId,
    threadMappingId,
    threadTokenId,
    reactionId,
    systemEmailDeliveryId,
  }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const channelIds = fixtures.map((f) => f.channelId)
  const tenantPlaceholders = tenantIds.map(() => '?').join(', ')
  const channelPlaceholders = channelIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(
    `delete from channel_ingest_dead_letters where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from message_channel_links where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from message_reactions where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from channel_thread_tokens where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from channel_thread_mappings where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from external_messages where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from external_conversations where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from communication_channel_folder_cursors where channel_id in (${channelPlaceholders})`,
    channelIds,
  )
  await em.execute(
    `delete from system_email_deliveries where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from scheduled_jobs where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  ).catch(() => undefined)
  await em.execute(
    `delete from integration_credentials where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  ).catch(() => undefined)
  await em.execute(
    `delete from communication_channels where tenant_id in (${tenantPlaceholders})`,
    tenantIds,
  )
}

async function insertDeadLetter(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    channelId: string
    createdAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into channel_ingest_dead_letters
      (id, tenant_id, organization_id, channel_id, provider_key, external_uid,
       external_message_id, error_class, error_message, raw_body, created_at)
     values (?, ?, ?, ?, 'fixture_email', ?, ?, 'ParseError', 'Malformed MIME', ?, ?)`,
    [
      id,
      input.tenantId,
      input.organizationId,
      input.channelId,
      `uid-${id.slice(0, 8)}`,
      `dl-msg-${id.slice(0, 8)}`,
      `placeholder-raw-body-${id.slice(0, 8)}`,
      input.createdAt,
    ],
  )
  return id
}

async function insertLink(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    externalConversationId: string
    externalMessageId?: string | null
    direction: 'inbound' | 'outbound'
    deliveryStatus: string
    channelPayload: Record<string, unknown> | null
    createdAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  const messageId = randomUUID()
  await em.execute(
    `insert into message_channel_links
      (id, message_id, external_conversation_id, external_message_id, provider_key, channel_type,
       direction, delivery_status, channel_payload, channel_content_type, interactive_state,
       channel_metadata, tenant_id, organization_id, created_at)
     values (?, ?, ?, ?, 'fixture_email', 'email', ?, ?, ?::jsonb, 'email/mime', ?::jsonb, ?::jsonb, ?, ?, ?)`,
    [
      id,
      messageId,
      input.externalConversationId,
      input.externalMessageId ?? null,
      input.direction,
      input.deliveryStatus,
      input.channelPayload === null ? null : JSON.stringify(input.channelPayload),
      JSON.stringify({ step: 'kept' }),
      JSON.stringify({ messageId: `<${id}@fixture.invalid>`, threadId: 'thr-1' }),
      input.tenantId,
      input.organizationId,
      input.createdAt,
    ],
  )
  return id
}

async function readScopedIds(
  em: EntityManager,
  table: string,
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from ${table} where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

async function readScopedLinks(
  em: EntityManager,
  tenantIds: string[],
): Promise<Map<string, LinkSnapshot>> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<LinkSnapshot[]>(
    `select id, direction, delivery_status, channel_payload, channel_metadata,
            interactive_state, channel_content_type, external_message_id
     from message_channel_links
     where tenant_id in (${placeholders})`,
    tenantIds,
  )
  return new Map(rows.map((row) => [row.id, row]))
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-comm-channels-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-comm-channels-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-COMMUNICATION-CHANNELS-RET-001: operational communication_channels retention pruner', () => {
  test('prunes old dead letters and clears eligible link payloads across two tenants while preserving retry/active/unrelated data and idempotency', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const veryOld = new Date(now - 180 * DAY_MS)
    const pastDeadLetterWindow = new Date(now - DEAD_LETTER_WINDOW_MS - HOUR_MS)
    const insideDeadLetterWindow = new Date(now - DEAD_LETTER_WINDOW_MS + HOUR_MS)
    const pastLinkWindow = new Date(now - LINK_WINDOW_MS - HOUR_MS)
    const insideLinkWindow = new Date(now - LINK_WINDOW_MS + HOUR_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'a', veryOld)
      const tenantB = await createTenantFixture(seedEm, 'b', veryOld)
      fixtures.push(tenantA, tenantB)

      const seedForTenant = async (fixture: TenantFixture) => {
        await insertDeadLetter(seedEm, { ...fixture, createdAt: pastDeadLetterWindow })
        const youngDeadLetter = await insertDeadLetter(seedEm, {
          ...fixture,
          createdAt: insideDeadLetterWindow,
        })

        const oldInbound = await insertLink(seedEm, {
          ...fixture,
          direction: 'inbound',
          deliveryStatus: 'received',
          channelPayload: { html: '<p>old inbound</p>' },
          createdAt: pastLinkWindow,
        })
        const oldOutboundDelivered = await insertLink(seedEm, {
          ...fixture,
          direction: 'outbound',
          deliveryStatus: 'delivered',
          channelPayload: { text: 'old delivered' },
          createdAt: pastLinkWindow,
        })
        const oldOutboundFailed = await insertLink(seedEm, {
          ...fixture,
          direction: 'outbound',
          deliveryStatus: 'failed',
          channelPayload: { text: 'old failed' },
          createdAt: pastLinkWindow,
        })

        const oldOutboundPending = await insertLink(seedEm, {
          ...fixture,
          direction: 'outbound',
          deliveryStatus: 'pending',
          channelPayload: { text: 'pending retry' },
          createdAt: veryOld,
        })
        const oldOutboundQueued = await insertLink(seedEm, {
          ...fixture,
          direction: 'outbound',
          deliveryStatus: 'queued',
          channelPayload: { text: 'queued retry' },
          createdAt: veryOld,
        })
        const youngInbound = await insertLink(seedEm, {
          ...fixture,
          direction: 'inbound',
          deliveryStatus: 'received',
          channelPayload: { html: '<p>young inbound</p>' },
          createdAt: insideLinkWindow,
        })

        return {
          youngDeadLetter,
          clearedLinks: [oldInbound, oldOutboundDelivered, oldOutboundFailed],
          preservedLinks: [oldOutboundPending, oldOutboundQueued, youngInbound],
        }
      }

      const seededA = await seedForTenant(tenantA)
      const seededB = await seedForTenant(tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/communication_channels/workers/retention-prune',
      )

      await withEnvVars(
        {
          [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: undefined,
          [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: undefined,
        },
        async () => {
          const ctx = makeWorkerContext(container)

          // Cross-module payload must be ignored.
          await worker.default(makeWorkerJob({ module: 'auth' }), ctx)
          expect(await readScopedIds(getEm(container), 'channel_ingest_dead_letters', tenantIds)).toHaveLength(4)

          // First run prunes old dead letters and clears eligible link payloads.
          const firstRun = await worker.handleCommunicationChannelsRetentionPruneJob(
            makeWorkerJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
            ctx,
            { continuationQueue: null, logReport: false },
          )
          expect(firstRun?.errors).toEqual([])
          expect(firstRun?.results[0]?.table).toBe(CHANNEL_INGEST_DEAD_LETTERS_TABLE)
          expect(firstRun?.results[1]?.table).toBe(MESSAGE_CHANNEL_LINKS_TABLE)

          expect(
            await readScopedIds(getEm(container), 'channel_ingest_dead_letters', tenantIds),
          ).toEqual([seededA.youngDeadLetter, seededB.youngDeadLetter].sort())

          const links = await readScopedLinks(getEm(container), tenantIds)
          for (const id of [...seededA.clearedLinks, ...seededB.clearedLinks]) {
            const row = links.get(id)
            expect(row).toBeDefined()
            expect(row?.channel_payload).toBeNull()
            expect(row?.channel_metadata).toEqual({
              messageId: `<${id}@fixture.invalid>`,
              threadId: 'thr-1',
            })
            expect(row?.interactive_state).toEqual({ step: 'kept' })
            expect(row?.channel_content_type).toBe('email/mime')
          }

          for (const id of [...seededA.preservedLinks, ...seededB.preservedLinks]) {
            const row = links.get(id)
            expect(row).toBeDefined()
            expect(row?.channel_payload).not.toBeNull()
          }

          // Active transport & retry tables remain untouched.
          expect(
            await readScopedIds(getEm(container), 'communication_channels', tenantIds),
          ).toEqual([tenantA.channelId, tenantB.channelId].sort())
          expect(
            await readScopedIds(getEm(container), 'system_email_deliveries', tenantIds),
          ).toEqual([tenantA.systemEmailDeliveryId, tenantB.systemEmailDeliveryId].sort())

          // Second run is idempotent.
          const secondRun = await worker.handleCommunicationChannelsRetentionPruneJob(
            makeWorkerJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
            ctx,
            { continuationQueue: null, logReport: false },
          )
          expect(secondRun?.errors).toEqual([])
          expect(secondRun?.totalAffected).toBe(0)
        },
      )
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('honors 0 opt-off independently per table and preserves disabled schedules in setup', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = await createTenantFixture(seedEm, 'off-a', veryOld)
      const tenantB = await createTenantFixture(seedEm, 'off-b', veryOld)
      fixtures.push(tenantA, tenantB)

      const dlA = await insertDeadLetter(seedEm, { ...tenantA, createdAt: veryOld })
      const dlB = await insertDeadLetter(seedEm, { ...tenantB, createdAt: veryOld })
      const linkA = await insertLink(seedEm, {
        ...tenantA,
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: { html: '<p>keep when off</p>' },
        createdAt: veryOld,
      })
      const linkB = await insertLink(seedEm, {
        ...tenantB,
        direction: 'outbound',
        deliveryStatus: 'delivered',
        channelPayload: { text: 'keep when off' },
        createdAt: veryOld,
      })
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/communication_channels/workers/retention-prune',
      )
      const setupMod = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/communication_channels/setup',
      )

      await withEnvVars(
        {
          [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '0',
          [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '0',
        },
        async () => {
          const run = await worker.handleCommunicationChannelsRetentionPruneJob(
            makeWorkerJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
            makeWorkerContext(container),
            { continuationQueue: null, logReport: false },
          )
          expect(run?.totalAffected).toBe(0)
          expect(run?.results.every((r) => r.disabled)).toBe(true)
        },
      )

      expect(
        await readScopedIds(getEm(container), 'channel_ingest_dead_letters', tenantIds),
      ).toEqual([dlA, dlB].sort())
      const links = await readScopedLinks(getEm(container), tenantIds)
      expect(links.get(linkA)?.channel_payload).not.toBeNull()
      expect(links.get(linkB)?.channel_payload).not.toBeNull()

      // Schedule registration omits isEnabled so admin-disabled state survives seedDefaults.
      const scheduleId = stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY)
      const hasSchedulerService =
        typeof (container as { hasRegistration?: (name: string) => boolean }).hasRegistration === 'function'
          && (container as { hasRegistration: (name: string) => boolean }).hasRegistration('schedulerService')

      if (hasSchedulerService) {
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
          await setupMod.setup.seedDefaults?.({
            container,
            em: getEm(container),
            tenantId: tenantA.tenantId,
            organizationId: tenantA.organizationId,
          } as never)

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
            target_payload: { module: COMMUNICATION_CHANNELS_MODULE_ID },
            source_module: COMMUNICATION_CHANNELS_MODULE_ID,
          })

          await getEm(container).execute(
            'update scheduled_jobs set is_enabled = false where id = ?',
            [scheduleId],
          )

          await setupMod.setup.seedDefaults?.({
            container,
            em: getEm(container),
            tenantId: tenantB.tenantId,
            organizationId: tenantB.organizationId,
          } as never)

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
      } else {
        const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
        const proxyContainer = {
          hasRegistration: (name: string) =>
            name === 'schedulerService'
              || (typeof (container as { hasRegistration?: (key: string) => boolean }).hasRegistration === 'function'
                && (container as { hasRegistration: (key: string) => boolean }).hasRegistration(name)),
          resolve: (name: string) => {
            if (name === 'schedulerService') {
              return {
                register: async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
                  const existing = stored.get(registration.id)
                  const nextIsEnabled = registration.isEnabled !== undefined
                    ? registration.isEnabled
                    : (existing?.isEnabled ?? true)
                  stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
                },
              }
            }
            return container.resolve(name)
          },
        }
        await setupMod.setup.seedDefaults?.({
          container: proxyContainer,
          em: getEm(container),
          tenantId: tenantA.tenantId,
          organizationId: tenantA.organizationId,
        } as never)
        expect(stored.get(scheduleId)?.isEnabled).toBe(true)
        stored.get(scheduleId)!.isEnabled = false
        await setupMod.setup.seedDefaults?.({
          container: proxyContainer,
          em: getEm(container),
          tenantId: tenantB.tenantId,
          organizationId: tenantB.organizationId,
        } as never)
        expect(stored.get(scheduleId)?.isEnabled).toBe(false)
      }
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })
})
