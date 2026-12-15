/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationEnqueueOptions,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  AiAgentRun,
  AiAgentRunStep,
  AiAgentRunToolCall,
  AiChatConversation,
  AiChatConversationParticipant,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
  AiTokenUsageEvent,
} from '../../data/entities'
import { AiChatConversationRepository } from '../../data/repositories/AiChatConversationRepository'
import { createAiChatAttachmentReferencesService } from '../../lib/chat-attachment-references'
import { createAiAssistantPrivacyHandler } from '../../lib/privacy'
import {
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_RETENTION_SCHEDULE_KEY,
  AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR,
  AI_CHAT_MESSAGES_RETENTION_ENV_VAR,
  AI_MODERATION_FLAGS_RETENTION_ENV_VAR,
  AI_PENDING_ACTIONS_RETENTION_ENV_VAR,
  DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS,
  DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS,
  DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS,
  DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
} from '../../lib/retention'
import {
  AI_ASSISTANT_RETENTION_INDEXES,
  Migration20261214235000_ai_assistant_retention_indexes,
} from '../../migrations/Migration20261214235000_ai_assistant_retention_indexes'
import privacyDeclaration from '../../privacy'
import { setup as aiAssistantSetup } from '../../setup'
import aiAssistantRetentionHandle, {
  handleAiAssistantRetentionPruneJob,
} from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const CONV_WINDOW_MS = DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS * DAY_MS
const MSG_WINDOW_MS = DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS * DAY_MS
const ACTION_WINDOW_MS = DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS * DAY_MS
const FLAG_WINDOW_MS = DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS * DAY_MS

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
    id: `pg-ai-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-AI-ASSISTANT-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    conversations: process.env[AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR],
    messages: process.env[AI_CHAT_MESSAGES_RETENTION_ENV_VAR],
    pendingActions: process.env[AI_PENDING_ACTIONS_RETENTION_ENV_VAR],
    moderationFlags: process.env[AI_MODERATION_FLAGS_RETENTION_ENV_VAR],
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
      jobId: `pg-ai-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function insertConversation(input: {
    tenantId: string
    organizationId: string | null
    conversationId: string
    ownerUserId: string
    title?: string
    status?: 'open' | 'closed'
    createdAt: Date
    lastMessageAt?: Date | null
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into ai_chat_conversations
        (id, tenant_id, organization_id, conversation_id, agent_id, owner_user_id, title,
         status, visibility, last_message_at, created_at, updated_at, deleted_at)
       values (?, ?, ?, ?, 'crm.assistant', ?, ?, ?, 'private', ?, ?, ?, ?)`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.conversationId,
        input.ownerUserId,
        input.title ?? 'Fixture chat',
        input.status ?? 'open',
        input.lastMessageAt ?? input.createdAt,
        input.createdAt,
        input.createdAt,
        input.deletedAt ?? null,
      ],
    )
    return id
  }

  async function insertParticipant(input: {
    tenantId: string
    organizationId: string | null
    conversationId: string
    userId: string
    role?: 'owner' | 'viewer' | 'commenter'
    createdAt: Date
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into ai_chat_conversation_participants
        (id, tenant_id, organization_id, conversation_id, user_id, role, created_at, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.conversationId,
        input.userId,
        input.role ?? 'owner',
        input.createdAt,
        input.createdAt,
        input.deletedAt ?? null,
      ],
    )
    return id
  }

  async function insertMessage(input: {
    tenantId: string
    organizationId: string | null
    conversationId: string
    role?: 'user' | 'assistant' | 'system'
    content?: string
    attachmentIds?: string[] | null
    createdByUserId?: string | null
    createdAt: Date
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into ai_chat_messages
        (id, tenant_id, organization_id, conversation_id, role, content, attachment_ids,
         created_by_user_id, created_at, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?)`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.conversationId,
        input.role ?? 'user',
        input.content ?? 'Fixture message',
        input.attachmentIds === undefined
          ? null
          : input.attachmentIds === null
            ? null
            : JSON.stringify(input.attachmentIds),
        input.createdByUserId ?? null,
        input.createdAt,
        input.createdAt,
        input.deletedAt ?? null,
      ],
    )
    return id
  }

  async function insertPendingAction(input: {
    tenantId: string
    organizationId: string | null
    conversationId?: string | null
    createdByUserId: string
    status: 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'executing' | 'failed'
    attachmentIds?: string[]
    createdAt: Date
    expiresAt?: Date
    resolvedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into ai_pending_actions
        (id, tenant_id, organization_id, agent_id, tool_name, conversation_id,
         normalized_input, field_diff, attachment_ids, idempotency_key,
         created_by_user_id, status, queue_mode, created_at, expires_at, resolved_at, channel)
       values (?, ?, ?, 'crm.assistant', 'customers.update_person', ?, '{}'::jsonb, '[]'::jsonb,
         ?::jsonb, ?, ?, ?, 'inline', ?, ?, ?, 'agent')`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.conversationId ?? null,
        JSON.stringify(input.attachmentIds ?? []),
        `idem_${id}`,
        input.createdByUserId,
        input.status,
        input.createdAt,
        input.expiresAt ?? new Date(input.createdAt.getTime() + 900_000),
        input.resolvedAt ?? null,
      ],
    )
    return id
  }

  async function insertModerationFlag(input: {
    tenantId: string
    organizationId: string | null
    userId: string
    createdAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into ai_moderation_flags
        (id, tenant_id, organization_id, agent_id, user_id, provider_id, model_id, categories, created_at)
       values (?, ?, ?, 'crm.assistant', ?, 'openai', 'omni-moderation-latest', '{"harassment":{"flagged":true,"score":0.9}}'::jsonb, ?)`,
      [id, input.tenantId, input.organizationId, input.userId, input.createdAt],
    )
    return id
  }

  async function readIds(
    table:
      | 'ai_chat_conversations'
      | 'ai_chat_conversation_participants'
      | 'ai_chat_messages'
      | 'ai_pending_actions'
      | 'ai_moderation_flags',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      `select id from ${table} order by id asc`,
    )
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'ai_assistant_ret_pg_test',
        POSTGRES_USER: 'ai_assistant_ret_pg_test',
        POSTGRES_PASSWORD: 'ai_assistant_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'ai_assistant_ret_pg_test',
      user: 'ai_assistant_ret_pg_test',
      password: 'ai_assistant_ret_pg_test',
      entities: [
        AiChatConversation,
        AiChatConversationParticipant,
        AiChatMessage,
        AiPendingAction,
        AiModerationFlag,
        AiTokenUsageEvent,
        AiAgentRun,
        AiAgentRunStep,
        AiAgentRunToolCall,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]
    delete process.env[AI_CHAT_MESSAGES_RETENTION_ENV_VAR]
    delete process.env[AI_PENDING_ACTIONS_RETENTION_ENV_VAR]
    delete process.env[AI_MODERATION_FLAGS_RETENTION_ENV_VAR]

    const f = fork()
    await f.execute('delete from ai_chat_messages')
    await f.execute('delete from ai_chat_conversation_participants')
    await f.execute('delete from ai_chat_conversations')
    await f.execute('delete from ai_pending_actions')
    await f.execute('delete from ai_moderation_flags')
  })

  afterAll(async () => {
    if (savedEnv.conversations === undefined) delete process.env[AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]
    else process.env[AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR] = savedEnv.conversations
    if (savedEnv.messages === undefined) delete process.env[AI_CHAT_MESSAGES_RETENTION_ENV_VAR]
    else process.env[AI_CHAT_MESSAGES_RETENTION_ENV_VAR] = savedEnv.messages
    if (savedEnv.pendingActions === undefined) delete process.env[AI_PENDING_ACTIONS_RETENTION_ENV_VAR]
    else process.env[AI_PENDING_ACTIONS_RETENTION_ENV_VAR] = savedEnv.pendingActions
    if (savedEnv.moderationFlags === undefined) delete process.env[AI_MODERATION_FLAGS_RETENTION_ENV_VAR]
    else process.env[AI_MODERATION_FLAGS_RETENTION_ENV_VAR] = savedEnv.moderationFlags

    await orm?.close(true)
    await postgres?.stop()
  })

  it('builds and rebuilds all concurrent retention and attachment reference indexes cleanly on real PostgreSQL', async () => {
    const downStatements = collectMigrationSql(
      Migration20261214235000_ai_assistant_retention_indexes,
      'down',
    )
    const upStatements = collectMigrationSql(
      Migration20261214235000_ai_assistant_retention_indexes,
      'up',
    )

    for (const sql of downStatements) {
      await fork().execute(sql)
    }
    for (const sql of upStatements) {
      await fork().execute(sql)
    }
    // Second up pass verifies drop-before-create idempotency (invalid stub cleanup).
    for (const sql of upStatements) {
      await fork().execute(sql)
    }

    const indexNames = AI_ASSISTANT_RETENTION_INDEXES.map((idx) => idx.name)
    const placeholders = indexNames.map(() => '?').join(', ')
    const rows = await fork().execute<Array<{ indexname: string; indisvalid: boolean }>>(
      `select c.relname as indexname, i.indisvalid
       from pg_index as i
       join pg_class as c on c.oid = i.indexrelid
       where c.relname in (${placeholders})
       order by c.relname asc`,
      indexNames,
      'all',
    )

    expect(rows.map((r) => r.indexname)).toEqual([...indexNames].sort())
    expect(rows.every((r) => r.indisvalid === true)).toBe(true)
  })

  it('enforces exact age/state rules across two tenants, attachment reference controls, idempotency, and active chat regression', async () => {
    const now = new Date()
    const oldConvAt = new Date(now.getTime() - CONV_WINDOW_MS - HOUR_MS)
    const youngConvAt = new Date(now.getTime() - CONV_WINDOW_MS + HOUR_MS)
    const oldMsgAt = new Date(now.getTime() - MSG_WINDOW_MS - HOUR_MS)
    const youngMsgAt = new Date(now.getTime() - MSG_WINDOW_MS + HOUR_MS)
    const oldActionAt = new Date(now.getTime() - ACTION_WINDOW_MS - HOUR_MS)
    const youngActionAt = new Date(now.getTime() - ACTION_WINDOW_MS + HOUR_MS)
    const veryOldCreatedAt = new Date(now.getTime() - 120 * DAY_MS)
    const oldFlagAt = new Date(now.getTime() - FLAG_WINDOW_MS - HOUR_MS)
    const youngFlagAt = new Date(now.getTime() - FLAG_WINDOW_MS + HOUR_MS)

    const tenantA = {
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      userId: randomUUID(),
      collaboratorId: randomUUID(),
    }
    const tenantB = {
      tenantId: randomUUID(),
      organizationId: null as string | null,
      userId: randomUUID(),
      collaboratorId: randomUUID(),
    }

    // Attachment draft IDs to validate aiChatAttachmentReferences controls
    const draftOldConvOnly = randomUUID()
    const draftSharedWithLive = randomUUID()
    const draftYoungSoftDeletedConv = randomUUID()
    const draftLiveMsg = randomUUID()
    const draftOldStandaloneMsg = randomUUID()
    const draftYoungStandaloneMsg = randomUUID()
    const draftOldActionOnly = randomUUID()
    const draftSharedWithPending = randomUUID()
    const draftActivePending = randomUUID()
    const draftNeverReferenced = randomUUID()

    const expectedKeptConvs: string[] = []
    const expectedKeptParticipants: string[] = []
    const expectedKeptMessages: string[] = []
    const expectedKeptActions: string[] = []
    const expectedKeptFlags: string[] = []

    const seedTenant = async (
      tenant: { tenantId: string; organizationId: string | null; userId: string; collaboratorId: string },
      isTenantA: boolean,
    ) => {
      // 1. Old soft-deleted conversation (>30d) -> MUST BE DELETED with participants & messages
      const oldConvKey = `conv-old-${tenant.tenantId.slice(0, 8)}`
      await insertConversation({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: oldConvKey,
        ownerUserId: tenant.userId,
        status: 'closed',
        createdAt: veryOldCreatedAt,
        deletedAt: oldConvAt,
      })
      await insertParticipant({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: oldConvKey,
        userId: tenant.userId,
        role: 'owner',
        createdAt: veryOldCreatedAt,
      })
      await insertParticipant({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: oldConvKey,
        userId: tenant.collaboratorId,
        role: 'viewer',
        createdAt: veryOldCreatedAt,
      })
      await insertMessage({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: oldConvKey,
        content: 'old deleted conv msg',
        attachmentIds: isTenantA ? [draftOldConvOnly, draftSharedWithLive] : [],
        createdByUserId: tenant.userId,
        createdAt: veryOldCreatedAt,
        deletedAt: oldConvAt,
      })

      // 2. Young soft-deleted conversation (<30d) -> MUST BE KEPT with participants & messages
      const youngConvKey = `conv-young-${tenant.tenantId.slice(0, 8)}`
      expectedKeptConvs.push(
        await insertConversation({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: youngConvKey,
          ownerUserId: tenant.userId,
          status: 'closed',
          createdAt: veryOldCreatedAt,
          deletedAt: youngConvAt,
        }),
      )
      expectedKeptParticipants.push(
        await insertParticipant({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: youngConvKey,
          userId: tenant.userId,
          createdAt: veryOldCreatedAt,
        }),
      )
      expectedKeptMessages.push(
        await insertMessage({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: youngConvKey,
          content: 'young deleted conv msg',
          attachmentIds: isTenantA ? [draftYoungSoftDeletedConv] : [],
          createdByUserId: tenant.userId,
          createdAt: veryOldCreatedAt,
          deletedAt: youngConvAt,
        }),
      )

      // 3. Live conversation (created 120d ago, deleted_at IS NULL) -> MUST BE KEPT
      const liveConvKey = `conv-live-${tenant.tenantId.slice(0, 8)}`
      expectedKeptConvs.push(
        await insertConversation({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: liveConvKey,
          ownerUserId: tenant.userId,
          title: 'Active chat',
          status: 'open',
          createdAt: veryOldCreatedAt,
          lastMessageAt: now,
          deletedAt: null,
        }),
      )
      expectedKeptParticipants.push(
        await insertParticipant({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: liveConvKey,
          userId: tenant.userId,
          createdAt: veryOldCreatedAt,
        }),
      )
      expectedKeptMessages.push(
        await insertMessage({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: liveConvKey,
          content: 'live message in active chat',
          attachmentIds: isTenantA ? [draftLiveMsg, draftSharedWithLive] : [],
          createdByUserId: tenant.userId,
          createdAt: veryOldCreatedAt,
          deletedAt: null,
        }),
      )
      // Old standalone soft-deleted message (>30d) inside live conversation -> MUST BE DELETED
      await insertMessage({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: liveConvKey,
        content: 'old standalone deleted msg',
        attachmentIds: isTenantA ? [draftOldStandaloneMsg] : [],
        createdByUserId: tenant.userId,
        createdAt: veryOldCreatedAt,
        deletedAt: oldMsgAt,
      })
      // Young standalone soft-deleted message (<30d) inside live conversation -> MUST BE KEPT
      expectedKeptMessages.push(
        await insertMessage({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: liveConvKey,
          content: 'young standalone deleted msg',
          attachmentIds: isTenantA ? [draftYoungStandaloneMsg] : [],
          createdByUserId: tenant.userId,
          createdAt: veryOldCreatedAt,
          deletedAt: youngMsgAt,
        }),
      )

      // 4. Shared conversation_id edge case: old soft-deleted row + live recreated row ->
      //    old soft-deleted conversation row & old deleted msg removed, live row/participant/msg KEPT!
      if (isTenantA) {
        const reusedKey = 'conv-reused-id'
        await insertConversation({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: reusedKey,
          ownerUserId: tenant.userId,
          status: 'closed',
          createdAt: veryOldCreatedAt,
          deletedAt: oldConvAt,
        })
        expectedKeptConvs.push(
          await insertConversation({
            tenantId: tenant.tenantId,
            organizationId: tenant.organizationId,
            conversationId: reusedKey,
            ownerUserId: tenant.userId,
            status: 'open',
            createdAt: now,
            deletedAt: null,
          }),
        )
        expectedKeptParticipants.push(
          await insertParticipant({
            tenantId: tenant.tenantId,
            organizationId: tenant.organizationId,
            conversationId: reusedKey,
            userId: tenant.userId,
            createdAt: now,
          }),
        )
        await insertMessage({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: reusedKey,
          content: 'old deleted msg from prior incarnation',
          createdByUserId: tenant.userId,
          createdAt: veryOldCreatedAt,
          deletedAt: oldConvAt,
        })
        expectedKeptMessages.push(
          await insertMessage({
            tenantId: tenant.tenantId,
            organizationId: tenant.organizationId,
            conversationId: reusedKey,
            content: 'live msg from recreated conversation',
            createdByUserId: tenant.userId,
            createdAt: now,
            deletedAt: null,
          }),
        )
      }

      // 5. Pending actions: all 4 terminal statuses older than 90d -> DELETED
      await insertPendingAction({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        conversationId: liveConvKey,
        createdByUserId: tenant.userId,
        status: 'confirmed',
        attachmentIds: isTenantA ? [draftOldActionOnly, draftSharedWithPending] : [],
        createdAt: veryOldCreatedAt,
        resolvedAt: oldActionAt,
      })
      await insertPendingAction({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        createdByUserId: tenant.userId,
        status: 'cancelled',
        createdAt: veryOldCreatedAt,
        resolvedAt: oldActionAt,
      })
      await insertPendingAction({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        createdByUserId: tenant.userId,
        status: 'expired',
        createdAt: veryOldCreatedAt,
        resolvedAt: oldActionAt,
      })
      // resolved_at IS NULL -> falls back to created_at (< cutoff) -> DELETED
      await insertPendingAction({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        createdByUserId: tenant.userId,
        status: 'failed',
        createdAt: oldActionAt,
        resolvedAt: null,
      })

      // Recently resolved terminal action (created 120d ago, resolved within 90d) -> KEPT
      expectedKeptActions.push(
        await insertPendingAction({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          createdByUserId: tenant.userId,
          status: 'confirmed',
          createdAt: veryOldCreatedAt,
          resolvedAt: youngActionAt,
        }),
      )
      // Active pending & executing actions (even created 120d ago) -> KEPT
      expectedKeptActions.push(
        await insertPendingAction({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          conversationId: liveConvKey,
          createdByUserId: tenant.userId,
          status: 'pending',
          attachmentIds: isTenantA ? [draftActivePending, draftSharedWithPending] : [],
          createdAt: veryOldCreatedAt,
          resolvedAt: null,
        }),
      )
      expectedKeptActions.push(
        await insertPendingAction({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          createdByUserId: tenant.userId,
          status: 'executing',
          createdAt: veryOldCreatedAt,
          resolvedAt: null,
        }),
      )

      // 6. Moderation flags: >365d DELETED, <365d KEPT
      await insertModerationFlag({
        tenantId: tenant.tenantId,
        organizationId: tenant.organizationId,
        userId: tenant.userId,
        createdAt: oldFlagAt,
      })
      expectedKeptFlags.push(
        await insertModerationFlag({
          tenantId: tenant.tenantId,
          organizationId: tenant.organizationId,
          userId: tenant.userId,
          createdAt: youngFlagAt,
        }),
      )

      return { liveConvKey }
    }

    const seededA = await seedTenant(tenantA, true)
    await seedTenant(tenantB, false)

    const allDraftIds = [
      draftOldConvOnly,
      draftSharedWithLive,
      draftYoungSoftDeletedConv,
      draftLiveMsg,
      draftOldStandaloneMsg,
      draftYoungStandaloneMsg,
      draftOldActionOnly,
      draftSharedWithPending,
      draftActivePending,
      draftNeverReferenced,
    ]
    const attachmentRefService = createAiChatAttachmentReferencesService(() => em())

    // Before pruning: every draft referenced by live OR unpruned soft-deleted rows / pending actions stays protected.
    const unreferencedBefore = await attachmentRefService.filterUnreferenced(allDraftIds)
    expect(unreferencedBefore).toEqual([draftNeverReferenced])

    // Run worker handler (default export) with module payload.
    await aiAssistantRetentionHandle(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
    )

    expect(await readIds('ai_chat_conversations')).toEqual([...expectedKeptConvs].sort())
    expect(await readIds('ai_chat_conversation_participants')).toEqual(
      [...expectedKeptParticipants].sort(),
    )
    expect(await readIds('ai_chat_messages')).toEqual([...expectedKeptMessages].sort())
    expect(await readIds('ai_pending_actions')).toEqual([...expectedKeptActions].sort())
    expect(await readIds('ai_moderation_flags')).toEqual([...expectedKeptFlags].sort())

    // After pruning: drafts whose ONLY references were pruned become unreferenced;
    // shared drafts and drafts referenced by live/unpruned rows stay protected!
    const unreferencedAfter = await attachmentRefService.filterUnreferenced(allDraftIds)
    expect(unreferencedAfter).toEqual([
      draftOldConvOnly,
      draftOldStandaloneMsg,
      draftOldActionOnly,
      draftNeverReferenced,
    ])
    expect(unreferencedAfter).not.toContain(draftSharedWithLive)
    expect(unreferencedAfter).not.toContain(draftSharedWithPending)
    expect(unreferencedAfter).not.toContain(draftYoungSoftDeletedConv)
    expect(unreferencedAfter).not.toContain(draftYoungStandaloneMsg)
    expect(unreferencedAfter).not.toContain(draftLiveMsg)
    expect(unreferencedAfter).not.toContain(draftActivePending)

    // Idempotency: second run changes nothing.
    const secondRun = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
      { continuationQueue: null },
    )
    expect(secondRun?.errors).toEqual([])
    expect(secondRun?.totalAffected).toBe(0)
    expect(await readIds('ai_chat_conversations')).toEqual([...expectedKeptConvs].sort())
    expect(await readIds('ai_chat_messages')).toEqual([...expectedKeptMessages].sort())
    expect(await readIds('ai_pending_actions')).toEqual([...expectedKeptActions].sort())
    expect(await readIds('ai_moderation_flags')).toEqual([...expectedKeptFlags].sort())

    // Active chat regression: active conversation remains readable, updatable, and appendable.
    const repo = new AiChatConversationRepository(fork())
    const chatCtx = {
      tenantId: tenantA.tenantId,
      organizationId: tenantA.organizationId,
      userId: tenantA.userId,
    }
    const transcriptBefore = await repo.getTranscript(seededA.liveConvKey, chatCtx)
    expect(transcriptBefore).not.toBeNull()
    expect(transcriptBefore?.messages.map((m) => m.content)).toEqual([
      'live message in active chat',
    ])

    const appended = await repo.appendMessage(
      seededA.liveConvKey,
      { role: 'user', content: 'Follow-up after retention prune' },
      chatCtx,
    )
    expect(appended.content).toBe('Follow-up after retention prune')

    const updated = await repo.update(
      seededA.liveConvKey,
      { title: 'Active chat updated' },
      chatCtx,
    )
    expect(updated.title).toBe('Active chat updated')

    const listed = await repo.list(chatCtx)
    expect(listed.items.some((item) => item.conversationId === seededA.liveConvKey)).toBe(true)

    // Enterprise privacy conversation policy remains preserved.
    expect(privacyDeclaration.dataClasses[0]?.id).toBe('ai_assistant.conversations')
    expect(privacyDeclaration.dataClasses[0]?.retentionSetting).toBe(
      'ai_assistant.retention.conversationDays',
    )
    const privacyHandler = createAiAssistantPrivacyHandler(fork())
    const privacyDryRun = await privacyHandler.pruneExpired!(
      { tenantId: tenantA.tenantId, organizationId: tenantA.organizationId },
      new Date(now.getTime() + DAY_MS),
      { dryRun: true, limit: 20 },
    )
    // liveConvKey has an active pending action so privacyHandler skips it, while reusedKey is eligible.
    expect(privacyDryRun.done).toBe(true)
    expect(privacyDryRun.deleted).toBeGreaterThanOrEqual(1)
  })

  it('honors 0 opt-off individually (keeping soft-deleted conversation transcripts intact) and globally', async () => {
    const now = new Date()
    const oldAt = new Date(now.getTime() - 400 * DAY_MS)
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()

    const softDeletedConvKey = 'conv-soft-deleted-opt-off'
    const convId = await insertConversation({
      tenantId,
      organizationId,
      conversationId: softDeletedConvKey,
      ownerUserId: userId,
      status: 'closed',
      createdAt: oldAt,
      deletedAt: oldAt,
    })
    const partId = await insertParticipant({
      tenantId,
      organizationId,
      conversationId: softDeletedConvKey,
      userId,
      createdAt: oldAt,
    })
    const convMsgId = await insertMessage({
      tenantId,
      organizationId,
      conversationId: softDeletedConvKey,
      createdByUserId: userId,
      createdAt: oldAt,
      deletedAt: oldAt,
    })

    const liveConvKey = 'conv-live-opt-off'
    const liveConvId = await insertConversation({
      tenantId,
      organizationId,
      conversationId: liveConvKey,
      ownerUserId: userId,
      createdAt: oldAt,
      deletedAt: null,
    })
    const standaloneDeletedMsgId = await insertMessage({
      tenantId,
      organizationId,
      conversationId: liveConvKey,
      createdByUserId: userId,
      createdAt: oldAt,
      deletedAt: oldAt,
    })
    const actionId = await insertPendingAction({
      tenantId,
      organizationId,
      createdByUserId: userId,
      status: 'expired',
      createdAt: oldAt,
      resolvedAt: oldAt,
    })
    const flagId = await insertModerationFlag({
      tenantId,
      organizationId,
      userId,
      createdAt: oldAt,
    })

    // 1. All rules disabled with '0' -> nothing deleted.
    const allDisabled = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
      {
        env: {
          [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: '0',
          [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: '0',
          [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: '0',
          [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: '0',
        },
        continuationQueue: null,
      },
    )
    expect(allDisabled?.results.every((r) => r.disabled)).toBe(true)
    expect(await readIds('ai_chat_conversations')).toEqual([convId, liveConvId].sort())
    expect(await readIds('ai_chat_conversation_participants')).toEqual([partId])
    expect(await readIds('ai_chat_messages')).toEqual([convMsgId, standaloneDeletedMsgId].sort())
    expect(await readIds('ai_pending_actions')).toEqual([actionId])
    expect(await readIds('ai_moderation_flags')).toEqual([flagId])

    // 2. Conversations disabled ('0') while messages enabled -> soft-deleted conversation
    //    AND its participants AND its messages MUST stay; standalone deleted msg is pruned!
    const convOnlyDisabled = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
      {
        env: {
          [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: '0',
          [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: '0',
          [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: '0',
        },
        continuationQueue: null,
      },
    )
    expect(convOnlyDisabled?.results[0]?.disabled).toBe(true)
    expect(convOnlyDisabled?.results[1]?.affected).toBe(1)
    expect(await readIds('ai_chat_conversations')).toEqual([convId, liveConvId].sort())
    expect(await readIds('ai_chat_conversation_participants')).toEqual([partId])
    expect(await readIds('ai_chat_messages')).toEqual([convMsgId])
  })

  it('bounds batch execution, enqueues a single coalesced continuation, and preserves admin-disabled schedule semantics', async () => {
    const now = new Date()
    const oldAt = new Date(now.getTime() - 400 * DAY_MS)
    const tenantId = randomUUID()
    const userId = randomUUID()

    for (let i = 0; i < 5; i += 1) {
      const convKey = `conv-batch-${i}`
      await insertConversation({
        tenantId,
        organizationId: null,
        conversationId: convKey,
        ownerUserId: userId,
        status: 'closed',
        createdAt: oldAt,
        deletedAt: oldAt,
      })
      await insertParticipant({
        tenantId,
        organizationId: null,
        conversationId: convKey,
        userId,
        createdAt: oldAt,
      })
      await insertMessage({
        tenantId,
        organizationId: null,
        conversationId: convKey,
        createdByUserId: userId,
        createdAt: oldAt,
        deletedAt: oldAt,
      })
      await insertModerationFlag({
        tenantId,
        organizationId: null,
        userId,
        createdAt: oldAt,
      })
    }

    const queued: Array<{
      payload: RetentionPrunePayload
      options?: RetentionContinuationEnqueueOptions
    }> = []
    const continuationQueue = {
      enqueue: async (
        payload: RetentionPrunePayload,
        options?: RetentionContinuationEnqueueOptions,
      ) => {
        queued.push({ payload, options })
        return `cont-${queued.length}`
      },
    }

    const bounded = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
      {
        batchSize: 2,
        maxBatches: 1,
        continuationQueue,
      },
    )

    expect(bounded?.hasMore).toBe(true)
    expect(bounded?.continuationQueued).toBe(true)
    expect(queued).toEqual([
      {
        payload: { module: AI_ASSISTANT_MODULE_ID },
        options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${AI_ASSISTANT_MODULE_ID}` } },
      },
    ])
    expect((await readIds('ai_chat_conversations')).length).toBe(3)
    expect((await readIds('ai_moderation_flags')).length).toBe(3)

    // Draining pass clears the remaining rows without enqueueing another continuation.
    const drained = await handleAiAssistantRetentionPruneJob(
      makeJob({ module: AI_ASSISTANT_MODULE_ID }),
      makeContext(),
      {
        batchSize: 10,
        continuationQueue,
      },
    )
    expect(drained?.hasMore).toBe(false)
    expect(drained?.continuationQueued).toBe(false)
    expect(await readIds('ai_chat_conversations')).toEqual([])
    expect(await readIds('ai_chat_conversation_participants')).toEqual([])
    expect(await readIds('ai_chat_messages')).toEqual([])
    expect(await readIds('ai_moderation_flags')).toEqual([])

    // Disabled schedule semantics via setup.seedDefaults:
    const scheduleStore = new Map<string, { isEnabled: boolean; registration: Record<string, unknown> }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected resolve(${name})`)
        return {
          register: async (registration: Record<string, unknown>) => {
            const id = String(registration.id)
            const prev = scheduleStore.get(id)
            const isEnabled =
              typeof registration.isEnabled === 'boolean'
                ? registration.isEnabled
                : (prev?.isEnabled ?? true)
            scheduleStore.set(id, { isEnabled, registration })
          },
        }
      },
    }

    const retentionScheduleId = stableScheduleUuid(AI_ASSISTANT_RETENTION_SCHEDULE_KEY)
    await aiAssistantSetup.seedDefaults?.({ container } as never)
    expect(scheduleStore.size).toBe(4)
    expect(scheduleStore.get(retentionScheduleId)?.isEnabled).toBe(true)
    expect('isEnabled' in (scheduleStore.get(retentionScheduleId)?.registration ?? {})).toBe(false)

    // Admin disables the schedule; subsequent seedDefaults must keep it disabled while preserving existing schedules.
    scheduleStore.get(retentionScheduleId)!.isEnabled = false
    await aiAssistantSetup.seedDefaults?.({ container } as never)
    expect(scheduleStore.get(retentionScheduleId)?.isEnabled).toBe(false)
    expect(scheduleStore.size).toBe(4)
  })
})
