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
import type { AiChatAttachmentReferencesService } from '../lib/chat-attachment-references'
import { AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY } from '../lib/chat-attachment-references'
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
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['ai_assistant'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const CONV_WINDOW_MS = DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS * DAY_MS
const MSG_WINDOW_MS = DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS * DAY_MS
const ACTION_WINDOW_MS = DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS * DAY_MS
const FLAG_WINDOW_MS = DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS * DAY_MS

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
  organizationId: string | null
  userId: string
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(`delete from ai_chat_messages where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(
    `delete from ai_chat_conversation_participants where tenant_id in (${placeholders})`,
    tenantIds,
  )
  await em.execute(`delete from ai_chat_conversations where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from ai_pending_actions where tenant_id in (${placeholders})`, tenantIds)
  await em.execute(`delete from ai_moderation_flags where tenant_id in (${placeholders})`, tenantIds)
}

function makeJob(payload: RetentionPrunePayload): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-ai-assistant-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

test.describe('TC-AI-ASSISTANT-RET-001: AI Assistant operational retention pruner', () => {
  test('prunes expired operational rows across two tenants, guards attachment references, stays idempotent, and honors 0 opt-off', async ({
    appRuntime,
  }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = [
      { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() },
      { tenantId: randomUUID(), organizationId: null, userId: randomUUID() },
    ]

    try {
      const em = getEm(container)
      const now = new Date()
      const oldConvAt = new Date(now.getTime() - CONV_WINDOW_MS - HOUR_MS)
      const youngConvAt = new Date(now.getTime() - CONV_WINDOW_MS + HOUR_MS)
      const oldMsgAt = new Date(now.getTime() - MSG_WINDOW_MS - HOUR_MS)
      const youngMsgAt = new Date(now.getTime() - MSG_WINDOW_MS + HOUR_MS)
      const oldActionAt = new Date(now.getTime() - ACTION_WINDOW_MS - HOUR_MS)
      const youngActionAt = new Date(now.getTime() - ACTION_WINDOW_MS + HOUR_MS)
      const oldFlagAt = new Date(now.getTime() - FLAG_WINDOW_MS - HOUR_MS)
      const youngFlagAt = new Date(now.getTime() - FLAG_WINDOW_MS + HOUR_MS)
      const veryOldAt = new Date(now.getTime() - 120 * DAY_MS)

      const draftPrunedOnly = randomUUID()
      const draftShared = randomUUID()
      const draftActivePending = randomUUID()
      const draftOrphan = randomUUID()

      const keptConversationIds: string[] = []
      const keptMessageIds: string[] = []
      const keptActionIds: string[] = []
      const keptFlagIds: string[] = []

      for (let idx = 0; idx < fixtures.length; idx += 1) {
        const f = fixtures[idx]
        const isFirst = idx === 0

        const oldConvKey = `tc-ai-ret-old-${f.tenantId.slice(0, 8)}`
        await em.execute(
          `insert into ai_chat_conversations
            (id, tenant_id, organization_id, conversation_id, agent_id, owner_user_id, status, visibility, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'crm.assistant', ?, 'closed', 'private', ?, ?, ?)`,
          [randomUUID(), f.tenantId, f.organizationId, oldConvKey, f.userId, veryOldAt, veryOldAt, oldConvAt],
        )
        await em.execute(
          `insert into ai_chat_conversation_participants
            (id, tenant_id, organization_id, conversation_id, user_id, role, created_at, updated_at)
           values (?, ?, ?, ?, ?, 'owner', ?, ?)`,
          [randomUUID(), f.tenantId, f.organizationId, oldConvKey, f.userId, veryOldAt, veryOldAt],
        )
        await em.execute(
          `insert into ai_chat_messages
            (id, tenant_id, organization_id, conversation_id, role, content, attachment_ids, created_by_user_id, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'user', 'expired soft-deleted chat msg', ?::jsonb, ?, ?, ?, ?)`,
          [
            randomUUID(),
            f.tenantId,
            f.organizationId,
            oldConvKey,
            JSON.stringify(isFirst ? [draftPrunedOnly, draftShared] : []),
            f.userId,
            veryOldAt,
            veryOldAt,
            oldConvAt,
          ],
        )

        const youngConvId = randomUUID()
        const youngConvKey = `tc-ai-ret-young-${f.tenantId.slice(0, 8)}`
        keptConversationIds.push(youngConvId)
        await em.execute(
          `insert into ai_chat_conversations
            (id, tenant_id, organization_id, conversation_id, agent_id, owner_user_id, status, visibility, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'crm.assistant', ?, 'closed', 'private', ?, ?, ?)`,
          [youngConvId, f.tenantId, f.organizationId, youngConvKey, f.userId, veryOldAt, veryOldAt, youngConvAt],
        )

        const liveConvId = randomUUID()
        const liveConvKey = `tc-ai-ret-live-${f.tenantId.slice(0, 8)}`
        keptConversationIds.push(liveConvId)
        await em.execute(
          `insert into ai_chat_conversations
            (id, tenant_id, organization_id, conversation_id, agent_id, owner_user_id, status, visibility, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'crm.assistant', ?, 'open', 'private', ?, ?, null)`,
          [liveConvId, f.tenantId, f.organizationId, liveConvKey, f.userId, veryOldAt, veryOldAt],
        )
        const liveMsgId = randomUUID()
        keptMessageIds.push(liveMsgId)
        await em.execute(
          `insert into ai_chat_messages
            (id, tenant_id, organization_id, conversation_id, role, content, attachment_ids, created_by_user_id, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'user', 'live msg', ?::jsonb, ?, ?, ?, null)`,
          [
            liveMsgId,
            f.tenantId,
            f.organizationId,
            liveConvKey,
            JSON.stringify(isFirst ? [draftShared] : []),
            f.userId,
            veryOldAt,
            veryOldAt,
          ],
        )
        // Old standalone soft-deleted message -> pruned
        await em.execute(
          `insert into ai_chat_messages
            (id, tenant_id, organization_id, conversation_id, role, content, created_by_user_id, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'user', 'old standalone deleted', ?, ?, ?, ?)`,
          [randomUUID(), f.tenantId, f.organizationId, liveConvKey, f.userId, veryOldAt, veryOldAt, oldMsgAt],
        )
        // Young standalone soft-deleted message -> kept
        const youngMsgId = randomUUID()
        keptMessageIds.push(youngMsgId)
        await em.execute(
          `insert into ai_chat_messages
            (id, tenant_id, organization_id, conversation_id, role, content, created_by_user_id, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'user', 'young standalone deleted', ?, ?, ?, ?)`,
          [youngMsgId, f.tenantId, f.organizationId, liveConvKey, f.userId, veryOldAt, veryOldAt, youngMsgAt],
        )

        // Old resolved pending action -> pruned
        await em.execute(
          `insert into ai_pending_actions
            (id, tenant_id, organization_id, agent_id, tool_name, normalized_input, field_diff, attachment_ids,
             idempotency_key, created_by_user_id, status, queue_mode, created_at, expires_at, resolved_at, channel)
           values (?, ?, ?, 'crm.assistant', 'customers.update_person', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
             ?, ?, 'confirmed', 'inline', ?, ?, ?, 'agent')`,
          [randomUUID(), f.tenantId, f.organizationId, `idem-old-${randomUUID()}`, f.userId, veryOldAt, veryOldAt, oldActionAt],
        )
        // Active pending action -> kept
        const activePendingId = randomUUID()
        keptActionIds.push(activePendingId)
        await em.execute(
          `insert into ai_pending_actions
            (id, tenant_id, organization_id, agent_id, tool_name, normalized_input, field_diff, attachment_ids,
             idempotency_key, created_by_user_id, status, queue_mode, created_at, expires_at, resolved_at, channel)
           values (?, ?, ?, 'crm.assistant', 'customers.update_person', '{}'::jsonb, '[]'::jsonb, ?::jsonb,
             ?, ?, 'pending', 'inline', ?, ?, null, 'agent')`,
          [
            activePendingId,
            f.tenantId,
            f.organizationId,
            JSON.stringify(isFirst ? [draftActivePending] : []),
            `idem-live-${randomUUID()}`,
            f.userId,
            veryOldAt,
            veryOldAt,
          ],
        )
        // Recently resolved terminal action -> kept
        const youngResolvedId = randomUUID()
        keptActionIds.push(youngResolvedId)
        await em.execute(
          `insert into ai_pending_actions
            (id, tenant_id, organization_id, agent_id, tool_name, normalized_input, field_diff, attachment_ids,
             idempotency_key, created_by_user_id, status, queue_mode, created_at, expires_at, resolved_at, channel)
           values (?, ?, ?, 'crm.assistant', 'customers.update_person', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
             ?, ?, 'cancelled', 'inline', ?, ?, ?, 'agent')`,
          [youngResolvedId, f.tenantId, f.organizationId, `idem-young-${randomUUID()}`, f.userId, veryOldAt, veryOldAt, youngActionAt],
        )

        // Old moderation flag -> pruned; young -> kept
        await em.execute(
          `insert into ai_moderation_flags
            (id, tenant_id, organization_id, agent_id, user_id, provider_id, model_id, categories, created_at)
           values (?, ?, ?, 'crm.assistant', ?, 'openai', 'omni-moderation-latest', '{}'::jsonb, ?)`,
          [randomUUID(), f.tenantId, f.organizationId, f.userId, oldFlagAt],
        )
        const youngFlagId = randomUUID()
        keptFlagIds.push(youngFlagId)
        await em.execute(
          `insert into ai_moderation_flags
            (id, tenant_id, organization_id, agent_id, user_id, provider_id, model_id, categories, created_at)
           values (?, ?, ?, 'crm.assistant', ?, 'openai', 'omni-moderation-latest', '{}'::jsonb, ?)`,
          [youngFlagId, f.tenantId, f.organizationId, f.userId, youngFlagAt],
        )
      }

      expect(container.hasRegistration(AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY)).toBe(true)
      const refService = container.resolve<AiChatAttachmentReferencesService>(
        AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
      )
      const checkIds = [draftPrunedOnly, draftShared, draftActivePending, draftOrphan]
      expect(await refService.filterUnreferenced(checkIds)).toEqual([draftOrphan])

      const aiWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/ai-assistant/modules/ai_assistant/workers/retention-prune',
      )

      const ctx = {
        jobId: `tc-ai-ret-job-${randomUUID()}`,
        attemptNumber: 1,
        queueName: RETENTION_PRUNE_QUEUE,
        resolve: <T = unknown>(name: string) => container.resolve<T>(name),
      }

      // 0 opt-off changes nothing.
      await withEnvVars(
        {
          [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: '0',
          [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: '0',
          [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: '0',
          [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: '0',
        },
        async () => {
          const disabledRes = await aiWorker.handleAiAssistantRetentionPruneJob(
            makeJob({ module: AI_ASSISTANT_MODULE_ID }),
            ctx,
            { continuationQueue: null },
          )
          expect(disabledRes?.results.every((r) => r.disabled)).toBe(true)
          expect(disabledRes?.totalAffected).toBe(0)
        },
      )

      // Default run prunes both tenants.
      await withEnvVars(
        {
          [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: undefined,
          [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: undefined,
          [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: undefined,
          [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: undefined,
        },
        async () => {
          await aiWorker.default(makeJob({ module: AI_ASSISTANT_MODULE_ID }), ctx)

          const tenantIds = fixtures.map((f) => f.tenantId)
          const placeholders = tenantIds.map(() => '?').join(', ')
          const remainingConvs = await getEm(container).execute<Array<{ id: string }>>(
            `select id from ai_chat_conversations where tenant_id in (${placeholders}) order by id asc`,
            tenantIds,
          )
          const remainingMsgs = await getEm(container).execute<Array<{ id: string }>>(
            `select id from ai_chat_messages where tenant_id in (${placeholders}) order by id asc`,
            tenantIds,
          )
          const remainingActions = await getEm(container).execute<Array<{ id: string }>>(
            `select id from ai_pending_actions where tenant_id in (${placeholders}) order by id asc`,
            tenantIds,
          )
          const remainingFlags = await getEm(container).execute<Array<{ id: string }>>(
            `select id from ai_moderation_flags where tenant_id in (${placeholders}) order by id asc`,
            tenantIds,
          )

          expect(remainingConvs.map((r) => r.id)).toEqual([...keptConversationIds].sort())
          expect(remainingMsgs.map((r) => r.id)).toEqual([...keptMessageIds].sort())
          expect(remainingActions.map((r) => r.id)).toEqual([...keptActionIds].sort())
          expect(remainingFlags.map((r) => r.id)).toEqual([...keptFlagIds].sort())

          // After pruning, only pruned-only and orphan drafts are unreferenced; shared & active stay protected.
          expect(await refService.filterUnreferenced(checkIds)).toEqual([
            draftPrunedOnly,
            draftOrphan,
          ])

          // Second run is a no-op.
          const second = await aiWorker.handleAiAssistantRetentionPruneJob(
            makeJob({ module: AI_ASSISTANT_MODULE_ID }),
            ctx,
            { continuationQueue: null },
          )
          expect(second?.totalAffected).toBe(0)
        },
      )

      expect(stableScheduleUuid(AI_ASSISTANT_RETENTION_SCHEDULE_KEY)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      )
    } finally {
      await cleanupFixtures(container, fixtures)
      await container.dispose()
    }
  })
})
