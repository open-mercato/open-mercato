import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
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
import { hashAuthToken } from '../lib/tokenHash'
import type { AuthService } from '../services/authService'

export const integrationMeta = {
  dependsOnModules: ['auth', 'messages'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

const SESSIONS_ENV_VAR = 'OM_AUTH_SESSIONS_RETENTION_DAYS'
const RESETS_ENV_VAR = 'OM_AUTH_PASSWORD_RESETS_RETENTION_DAYS'
const MSG_TOKENS_ENV_VAR = 'OM_MESSAGES_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS'

const AUTH_SCHEDULE_KEY = 'auth:retention-prune'
const MESSAGES_SCHEDULE_KEY = 'messages:retention-prune'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

type PgClient = InstanceType<typeof Client>

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('[internal] DATABASE_URL is required for TC-AUTH-RET-001')
  }
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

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
  userId: string
  roleId: string
  messageId: string
}

async function createTenantFixture(client: PgClient, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const roleId = randomUUID()
  const messageId = randomUUID()
  const now = new Date()

  await client.query(
    `insert into tenants (id, name, is_active, created_at, updated_at)
     values ($1, $2, true, $3, $3)`,
    [tenantId, `tc-auth-ret-${label}-${tenantId.slice(0, 8)}`, now],
  )
  await client.query(
    `insert into organizations
      (id, tenant_id, name, is_active, depth, ancestor_ids, child_ids, descendant_ids, created_at, updated_at)
     values ($1, $2, $3, true, 0, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $4, $4)`,
    [organizationId, tenantId, `tc-auth-ret-org-${label}`, now],
  )
  await client.query(
    `insert into users (id, tenant_id, organization_id, email, name, is_confirmed, kind, created_at, updated_at)
     values ($1, $2, $3, $4, $5, true, 'human', $6, $6)`,
    [userId, tenantId, organizationId, `fixture-${label}-${userId.slice(0, 8)}@example.invalid`, `Fixture ${label}`, now],
  )
  await client.query(
    `insert into roles (id, name, tenant_id, min_active_holders, created_at, updated_at)
     values ($1, $2, $3, 0, $4, $4)`,
    [roleId, `fixture-role-${label}-${roleId.slice(0, 8)}`, tenantId, now],
  )
  await client.query(
    `insert into user_roles (id, user_id, role_id, created_at)
     values ($1, $2, $3, $4)`,
    [randomUUID(), userId, roleId, now],
  )
  await client.query(
    `insert into messages
      (id, type, sender_user_id, subject, body, body_format, priority, status, is_draft, send_via_email, tenant_id, organization_id, created_at, updated_at)
     values ($1, 'default', $2, $3, 'Fixture message body', 'text', 'normal', 'sent', false, false, $4, $5, $6, $6)`,
    [messageId, userId, `Fixture message ${label}`, tenantId, organizationId, now],
  )

  return { tenantId, organizationId, userId, roleId, messageId }
}

async function cleanupFixtures(fixtures: TenantFixture[]): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const userIds = fixtures.map((f) => f.userId)
  const messageIds = fixtures.map((f) => f.messageId)

  await withDatabase(async (client) => {
    await client.query('delete from message_access_tokens where message_id = any($1::uuid[])', [messageIds])
    await client.query('delete from message_recipients where message_id = any($1::uuid[])', [messageIds])
    await client.query('delete from messages where id = any($1::uuid[])', [messageIds])
    await client.query('delete from sessions where user_id = any($1::uuid[])', [userIds])
    await client.query('delete from password_resets where user_id = any($1::uuid[])', [userIds])
    await client.query('delete from user_roles where user_id = any($1::uuid[])', [userIds])
    await client.query('delete from roles where tenant_id = any($1::uuid[])', [tenantIds])
    await client.query('delete from users where id = any($1::uuid[])', [userIds])
    await client.query('delete from organizations where tenant_id = any($1::uuid[])', [tenantIds])
    await client.query('delete from tenants where id = any($1::uuid[])', [tenantIds])
  })
}

async function insertSession(
  client: PgClient,
  input: { userId: string; rawToken: string; expiresAt: Date; deletedAt?: Date | null; createdAt?: Date },
): Promise<string> {
  const id = randomUUID()
  await client.query(
    `insert into sessions (id, user_id, token, expires_at, created_at, deleted_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [id, input.userId, hashAuthToken(input.rawToken), input.expiresAt, input.createdAt ?? new Date(), input.deletedAt ?? null],
  )
  return id
}

async function insertPasswordReset(
  client: PgClient,
  input: {
    userId: string
    rawToken: string
    expiresAt: Date
    usedAt?: Date | null
    deletedAt?: Date | null
    createdAt?: Date
  },
): Promise<string> {
  const id = randomUUID()
  await client.query(
    `insert into password_resets (id, user_id, token, expires_at, used_at, created_at, deleted_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.userId,
      hashAuthToken(input.rawToken),
      input.expiresAt,
      input.usedAt ?? null,
      input.createdAt ?? new Date(),
      input.deletedAt ?? null,
    ],
  )
  return id
}

async function insertMessageAccessToken(
  client: PgClient,
  input: {
    messageId: string
    recipientUserId: string
    rawToken: string
    expiresAt: Date
    usedAt?: Date | null
    useCount?: number
    createdAt?: Date
  },
): Promise<string> {
  const id = randomUUID()
  await client.query(
    `insert into message_access_tokens
      (id, message_id, recipient_user_id, token, expires_at, used_at, use_count, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      input.messageId,
      input.recipientUserId,
      hashAuthToken(input.rawToken),
      input.expiresAt,
      input.usedAt ?? null,
      input.useCount ?? 0,
      input.createdAt ?? new Date(),
    ],
  )
  return id
}

async function readSessionIds(userIds: string[]): Promise<string[]> {
  return withDatabase(async (client) => {
    const res = await client.query<{ id: string }>(
      'select id from sessions where user_id = any($1::uuid[]) order by id asc',
      [userIds],
    )
    return res.rows.map((r) => r.id)
  })
}

async function readPasswordResetIds(userIds: string[]): Promise<string[]> {
  return withDatabase(async (client) => {
    const res = await client.query<{ id: string }>(
      'select id from password_resets where user_id = any($1::uuid[]) order by id asc',
      [userIds],
    )
    return res.rows.map((r) => r.id)
  })
}

async function readMessageTokenIds(messageIds: string[]): Promise<string[]> {
  return withDatabase(async (client) => {
    const res = await client.query<{ id: string }>(
      'select id from message_access_tokens where message_id = any($1::uuid[]) order by id asc',
      [messageIds],
    )
    return res.rows.map((r) => r.id)
  })
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-auth-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-auth-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-AUTH-RET-001: operational auth & messages credential retention pruners', () => {
  test('prunes old eligible credentials across two tenants, keeps live auth/reset/message tokens working, keeps grace rows, and is idempotent', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 3 * DAY_MS)
    const insideWindow = new Date(now - DAY_MS + HOUR_MS)
    const futureExpiry = new Date(now + 2 * DAY_MS)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'a')
        const tenantB = await createTenantFixture(client, 'b')
        fixtures.push(tenantA, tenantB)

        const seedForTenant = async (fixture: TenantFixture, tag: string) => {
          const liveSessionToken = `live-sess-${tag}-${randomUUID()}`
          const liveResetToken = `live-reset-${tag}-${randomUUID()}`

          const expiredOldSession = await insertSession(client, {
            userId: fixture.userId,
            rawToken: `exp-old-sess-${tag}-${randomUUID()}`,
            expiresAt: pastWindow,
          })
          const revokedOldSession = await insertSession(client, {
            userId: fixture.userId,
            rawToken: `rev-old-sess-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            deletedAt: pastWindow,
          })
          const liveSession = await insertSession(client, {
            userId: fixture.userId,
            rawToken: liveSessionToken,
            expiresAt: futureExpiry,
          })
          const expiredYoungSession = await insertSession(client, {
            userId: fixture.userId,
            rawToken: `exp-yng-sess-${tag}-${randomUUID()}`,
            expiresAt: insideWindow,
          })
          const revokedYoungSession = await insertSession(client, {
            userId: fixture.userId,
            rawToken: `rev-yng-sess-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            deletedAt: insideWindow,
          })

          const usedOldReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `used-old-rst-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            usedAt: pastWindow,
          })
          const expiredOldReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `exp-old-rst-${tag}-${randomUUID()}`,
            expiresAt: pastWindow,
          })
          const deletedOldReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `del-old-rst-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            deletedAt: olderStill,
          })
          const liveReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: liveResetToken,
            expiresAt: futureExpiry,
          })
          const usedYoungReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `used-yng-rst-${tag}-${randomUUID()}`,
            expiresAt: olderStill,
            usedAt: insideWindow,
          })
          const expiredYoungReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `exp-yng-rst-${tag}-${randomUUID()}`,
            expiresAt: insideWindow,
          })
          const deletedYoungReset = await insertPasswordReset(client, {
            userId: fixture.userId,
            rawToken: `del-yng-rst-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            deletedAt: insideWindow,
          })

          const expiredOldMsgToken = await insertMessageAccessToken(client, {
            messageId: fixture.messageId,
            recipientUserId: fixture.userId,
            rawToken: `exp-old-msg-${tag}-${randomUUID()}`,
            expiresAt: pastWindow,
          })
          const unexpiredUnusedMsgToken = await insertMessageAccessToken(client, {
            messageId: fixture.messageId,
            recipientUserId: fixture.userId,
            rawToken: `live-msg-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
          })
          const unexpiredPreviouslyUsedMsgToken = await insertMessageAccessToken(client, {
            messageId: fixture.messageId,
            recipientUserId: fixture.userId,
            rawToken: `live-used-msg-${tag}-${randomUUID()}`,
            expiresAt: futureExpiry,
            usedAt: olderStill,
            useCount: 1,
          })
          const expiredYoungMsgToken = await insertMessageAccessToken(client, {
            messageId: fixture.messageId,
            recipientUserId: fixture.userId,
            rawToken: `exp-yng-msg-${tag}-${randomUUID()}`,
            expiresAt: insideWindow,
          })

          return {
            fixture,
            liveSessionToken,
            liveResetToken,
            deletedSessions: [expiredOldSession, revokedOldSession],
            keptSessions: [liveSession, expiredYoungSession, revokedYoungSession],
            deletedResets: [usedOldReset, expiredOldReset, deletedOldReset],
            keptResets: [liveReset, usedYoungReset, expiredYoungReset, deletedYoungReset],
            deletedMsgTokens: [expiredOldMsgToken],
            keptMsgTokens: [unexpiredUnusedMsgToken, unexpiredPreviouslyUsedMsgToken, expiredYoungMsgToken],
            liveSession,
            unexpiredUnusedMsgToken,
          }
        }

        return {
          a: await seedForTenant(tenantA, 'a'),
          b: await seedForTenant(tenantB, 'b'),
        }
      })

      const authWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/auth/workers/retention-prune',
      )
      const messagesWorker = await importFromAppRuntime<typeof import('../../messages/workers/retention-prune')>(
        '@open-mercato/core/modules/messages/workers/retention-prune',
      )
      const tokenConsumption = await importFromAppRuntime<typeof import('../../messages/lib/tokenConsumption')>(
        '@open-mercato/core/modules/messages/lib/tokenConsumption',
      )

      const userIds = [seeded.a.fixture.userId, seeded.b.fixture.userId]
      const messageIds = [seeded.a.fixture.messageId, seeded.b.fixture.messageId]

      await withEnvVars(
        {
          [SESSIONS_ENV_VAR]: undefined,
          [RESETS_ENV_VAR]: undefined,
          [MSG_TOKENS_ENV_VAR]: undefined,
        },
        async () => {
          const container = await appRuntime()
          const ctx = makeWorkerContext(container)

          // Cross-module payload isolation: wrong module payload must be a no-op.
          await authWorker.default(makeWorkerJob({ module: 'messages' }), ctx)
          await messagesWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
          expect(await readSessionIds(userIds)).toHaveLength(10)
          expect(await readPasswordResetIds(userIds)).toHaveLength(14)
          expect(await readMessageTokenIds(messageIds)).toHaveLength(8)

          // Run auth retention pruner.
          await authWorker.default(makeWorkerJob({ module: 'auth' }), ctx)

          const expectedKeptSessions = [...seeded.a.keptSessions, ...seeded.b.keptSessions].sort()
          const expectedKeptResets = [...seeded.a.keptResets, ...seeded.b.keptResets].sort()
          expect(await readSessionIds(userIds)).toEqual(expectedKeptSessions)
          expect(await readPasswordResetIds(userIds)).toEqual(expectedKeptResets)
          // Message tokens untouched until messages worker runs.
          expect(await readMessageTokenIds(messageIds)).toHaveLength(8)

          // Run messages retention pruner.
          await messagesWorker.default(makeWorkerJob({ module: 'messages' }), ctx)

          const expectedKeptMsgTokens = [...seeded.a.keptMsgTokens, ...seeded.b.keptMsgTokens].sort()
          expect(await readMessageTokenIds(messageIds)).toEqual(expectedKeptMsgTokens)

          // Live sessions, live reset links, and unexpired message tokens must still work.
          const authService = container.resolve<AuthService>('authService')
          const refreshedA = await authService.refreshFromSessionToken(seeded.a.liveSessionToken)
          const refreshedB = await authService.refreshFromSessionToken(seeded.b.liveSessionToken)
          expect(refreshedA?.user.id).toBe(seeded.a.fixture.userId)
          expect(refreshedA?.session.id).toBe(seeded.a.liveSession)
          expect(refreshedB?.user.id).toBe(seeded.b.fixture.userId)
          expect(refreshedB?.session.id).toBe(seeded.b.liveSession)

          expect(await authService.isPasswordResetTokenValid(seeded.a.liveResetToken)).toBe(true)
          expect(await authService.isPasswordResetTokenValid(seeded.b.liveResetToken)).toBe(true)

          const em = container.resolve<EntityManager>('em').fork()
          expect(
            await tokenConsumption.consumeMessageAccessToken(em, seeded.a.unexpiredUnusedMsgToken),
          ).toEqual({ ok: true })
          expect(
            await tokenConsumption.consumeMessageAccessToken(em, seeded.b.unexpiredUnusedMsgToken),
          ).toEqual({ ok: true })

          // Second run (with scheduler envelope fields) must be a no-op.
          await authWorker.default(
            makeWorkerJob({
              module: 'auth',
              tenantId: null,
              organizationId: null,
              _idempotencyKey: `sched-auth-${randomUUID()}`,
            }),
            ctx,
          )
          await messagesWorker.default(
            makeWorkerJob({
              module: 'messages',
              tenantId: null,
              organizationId: null,
              _idempotencyKey: `sched-msg-${randomUUID()}`,
            }),
            ctx,
          )

          expect(await readSessionIds(userIds)).toEqual(expectedKeptSessions)
          expect(await readPasswordResetIds(userIds)).toEqual(expectedKeptResets)
          expect(await readMessageTokenIds(messageIds)).toEqual(expectedKeptMsgTokens)
        },
      )
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('setting each env var to 0 disables pruning for that table across both tenants', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 10 * DAY_MS)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'opt-a')
        const tenantB = await createTenantFixture(client, 'opt-b')
        fixtures.push(tenantA, tenantB)

        const sessionIds = [
          await insertSession(client, { userId: tenantA.userId, rawToken: `opt-s-a-${randomUUID()}`, expiresAt: veryOld }),
          await insertSession(client, { userId: tenantB.userId, rawToken: `opt-s-b-${randomUUID()}`, expiresAt: veryOld }),
        ].sort()
        const resetIds = [
          await insertPasswordReset(client, { userId: tenantA.userId, rawToken: `opt-r-a-${randomUUID()}`, expiresAt: veryOld, usedAt: veryOld }),
          await insertPasswordReset(client, { userId: tenantB.userId, rawToken: `opt-r-b-${randomUUID()}`, expiresAt: veryOld, usedAt: veryOld }),
        ].sort()
        const tokenIds = [
          await insertMessageAccessToken(client, { messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: `opt-m-a-${randomUUID()}`, expiresAt: veryOld }),
          await insertMessageAccessToken(client, { messageId: tenantB.messageId, recipientUserId: tenantB.userId, rawToken: `opt-m-b-${randomUUID()}`, expiresAt: veryOld }),
        ].sort()

        return {
          userIds: [tenantA.userId, tenantB.userId],
          messageIds: [tenantA.messageId, tenantB.messageId],
          sessionIds,
          resetIds,
          tokenIds,
        }
      })

      const authWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/auth/workers/retention-prune',
      )
      const messagesWorker = await importFromAppRuntime<typeof import('../../messages/workers/retention-prune')>(
        '@open-mercato/core/modules/messages/workers/retention-prune',
      )

      await withEnvVars(
        {
          [SESSIONS_ENV_VAR]: '0',
          [RESETS_ENV_VAR]: '0',
          [MSG_TOKENS_ENV_VAR]: '0',
        },
        async () => {
          const container = await appRuntime()
          const ctx = makeWorkerContext(container)

          await authWorker.default(makeWorkerJob({ module: 'auth' }), ctx)
          await messagesWorker.default(makeWorkerJob({ module: 'messages' }), ctx)

          expect(await readSessionIds(seeded.userIds)).toEqual(seeded.sessionIds)
          expect(await readPasswordResetIds(seeded.userIds)).toEqual(seeded.resetIds)
          expect(await readMessageTokenIds(seeded.messageIds)).toEqual(seeded.tokenIds)
        },
      )
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('bounded owner batching drains across coalesced continuation payloads for auth and messages', async ({ appRuntime }) => {
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const oldAt = new Date(now - 5 * DAY_MS)
    const futureAt = new Date(now + 5 * DAY_MS)

    try {
      const seeded = await withDatabase(async (client) => {
        const tenantA = await createTenantFixture(client, 'batch-a')
        const tenantB = await createTenantFixture(client, 'batch-b')
        fixtures.push(tenantA, tenantB)

        for (let i = 0; i < 3; i += 1) {
          await insertSession(client, { userId: tenantA.userId, rawToken: `bs-a-${i}-${randomUUID()}`, expiresAt: oldAt })
          await insertPasswordReset(client, { userId: tenantA.userId, rawToken: `br-a-${i}-${randomUUID()}`, expiresAt: oldAt })
          await insertMessageAccessToken(client, { messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: `bm-a-${i}-${randomUUID()}`, expiresAt: oldAt })
        }
        for (let i = 0; i < 2; i += 1) {
          await insertSession(client, { userId: tenantB.userId, rawToken: `bs-b-${i}-${randomUUID()}`, expiresAt: oldAt })
          await insertPasswordReset(client, { userId: tenantB.userId, rawToken: `br-b-${i}-${randomUUID()}`, expiresAt: oldAt })
          await insertMessageAccessToken(client, { messageId: tenantB.messageId, recipientUserId: tenantB.userId, rawToken: `bm-b-${i}-${randomUUID()}`, expiresAt: oldAt })
        }

        const liveSessionId = await insertSession(client, { userId: tenantA.userId, rawToken: `bs-live-${randomUUID()}`, expiresAt: futureAt })
        const liveResetId = await insertPasswordReset(client, { userId: tenantA.userId, rawToken: `br-live-${randomUUID()}`, expiresAt: futureAt })
        const liveMsgTokenId = await insertMessageAccessToken(client, { messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: `bm-live-${randomUUID()}`, expiresAt: futureAt })

        return {
          userIds: [tenantA.userId, tenantB.userId],
          messageIds: [tenantA.messageId, tenantB.messageId],
          liveSessionId,
          liveResetId,
          liveMsgTokenId,
        }
      })

      const authWorker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/auth/workers/retention-prune',
      )
      const messagesWorker = await importFromAppRuntime<typeof import('../../messages/workers/retention-prune')>(
        '@open-mercato/core/modules/messages/workers/retention-prune',
      )

      await withEnvVars(
        {
          [SESSIONS_ENV_VAR]: '1',
          [RESETS_ENV_VAR]: '1',
          [MSG_TOKENS_ENV_VAR]: '1',
        },
        async () => {
          const container = await appRuntime()
          const ctx = makeWorkerContext(container)

          const authQueueItems: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
          const authQueue = {
            enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
              authQueueItems.push({ payload, options })
            },
          }
          const firstAuth = await authWorker.handleAuthRetentionPruneJob(
            makeWorkerJob({ module: 'auth' }),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue: authQueue, logReport: false },
          )
          expect(firstAuth?.hasMore).toBe(true)
          expect(firstAuth?.continuationQueued).toBe(true)
          expect(authQueueItems).toEqual([
            { payload: { module: 'auth' }, options: { coalesce: { key: 'retention-prune:auth' } } },
          ])

          let authRounds = 1
          while (authQueueItems.length > 0 && authRounds < 10) {
            const next = authQueueItems.shift()!
            authRounds += 1
            await authWorker.handleAuthRetentionPruneJob(
              makeWorkerJob(next.payload),
              ctx,
              { batchSize: 2, maxBatches: 1, continuationQueue: authQueue, logReport: false },
            )
          }
          expect(authQueueItems).toHaveLength(0)
          expect(await readSessionIds(seeded.userIds)).toEqual([seeded.liveSessionId])
          expect(await readPasswordResetIds(seeded.userIds)).toEqual([seeded.liveResetId])

          const msgQueueItems: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
          const msgQueue = {
            enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
              msgQueueItems.push({ payload, options })
            },
          }
          const firstMsg = await messagesWorker.handleMessagesRetentionPruneJob(
            makeWorkerJob({ module: 'messages' }),
            ctx,
            { batchSize: 2, maxBatches: 1, continuationQueue: msgQueue, logReport: false },
          )
          expect(firstMsg?.hasMore).toBe(true)
          expect(firstMsg?.continuationQueued).toBe(true)
          expect(msgQueueItems).toEqual([
            { payload: { module: 'messages' }, options: { coalesce: { key: 'retention-prune:messages' } } },
          ])

          let msgRounds = 1
          while (msgQueueItems.length > 0 && msgRounds < 10) {
            const next = msgQueueItems.shift()!
            msgRounds += 1
            await messagesWorker.handleMessagesRetentionPruneJob(
              makeWorkerJob(next.payload),
              ctx,
              { batchSize: 2, maxBatches: 1, continuationQueue: msgQueue, logReport: false },
            )
          }
          expect(msgQueueItems).toHaveLength(0)
          expect(await readMessageTokenIds(seeded.messageIds)).toEqual([seeded.liveMsgTokenId])
        },
      )
    } finally {
      await cleanupFixtures(fixtures)
    }
  })

  test('setup.seedDefaults registers system schedules for auth and messages and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const authScheduleId = stableScheduleUuid(AUTH_SCHEDULE_KEY)
    const msgScheduleId = stableScheduleUuid(MESSAGES_SCHEDULE_KEY)
    const scheduleIds = [authScheduleId, msgScheduleId]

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

    const beforeRows = await withDatabase(async (client) => {
      const res = await client.query<ScheduleRow>(
        `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
           from scheduled_jobs where id = any($1::uuid[])`,
        [scheduleIds],
      )
      return new Map(res.rows.map((row) => [row.id, row]))
    })

    try {
      const authSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/auth/setup',
      )
      const messagesSetup = await importFromAppRuntime<typeof import('../../messages/setup')>(
        '@open-mercato/core/modules/messages/setup',
      )

      const seedCtx1 = {
        container,
        em: container.resolve('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await authSetup.setup.seedDefaults?.(seedCtx1)
      await messagesSetup.setup.seedDefaults?.(seedCtx1)

      const registered = await withDatabase(async (client) => {
        const res = await client.query<ScheduleRow>(
          `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
             from scheduled_jobs where id = any($1::uuid[])`,
          [scheduleIds],
        )
        return new Map(res.rows.map((row) => [row.id, row]))
      })

      expect(registered.get(authScheduleId)).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: 'auth' },
        source_module: 'auth',
      })
      expect(registered.get(msgScheduleId)).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: 'messages' },
        source_module: 'messages',
      })

      // Simulate administrator disabling both schedules.
      await withDatabase(async (client) => {
        await client.query('update scheduled_jobs set is_enabled = false where id = any($1::uuid[])', [scheduleIds])
      })

      const seedCtx2 = {
        container,
        em: container.resolve('em'),
        tenantId: randomUUID(),
        organizationId: randomUUID(),
      }
      await authSetup.setup.seedDefaults?.(seedCtx2)
      await messagesSetup.setup.seedDefaults?.(seedCtx2)

      const afterRerun = await withDatabase(async (client) => {
        const res = await client.query<{ id: string; is_enabled: boolean }>(
          'select id, is_enabled from scheduled_jobs where id = any($1::uuid[])',
          [scheduleIds],
        )
        return new Map(res.rows.map((row) => [row.id, row.is_enabled]))
      })

      expect(afterRerun.get(authScheduleId)).toBe(false)
      expect(afterRerun.get(msgScheduleId)).toBe(false)
    } finally {
      await withDatabase(async (client) => {
        for (const id of scheduleIds) {
          const previous = beforeRows.get(id)
          if (previous) {
            await client.query('update scheduled_jobs set is_enabled = $2 where id = $1', [id, previous.is_enabled])
          } else {
            await client.query('delete from scheduled_jobs where id = $1', [id])
          }
        }
      })
    }
  })
})
