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
import { Tenant, Organization } from '../../../directory/data/entities'
import { Message, MessageAccessToken, MessageRecipient } from '../../../messages/data/entities'
import {
  MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR,
  MESSAGES_RETENTION_SCHEDULE_KEY,
} from '../../../messages/lib/retention'
import { consumeMessageAccessToken } from '../../../messages/lib/tokenConsumption'
import { Migration20261214223100_messages_retention_indexes } from '../../../messages/migrations/Migration20261214223100_messages_retention_indexes'
import { setup as messagesSetup } from '../../../messages/setup'
import messagesRetentionHandle, {
  handleMessagesRetentionPruneJob,
} from '../../../messages/workers/retention-prune'
import { EmailChangeRequest, LoginToken, PasswordReset, Role, Session, User, UserRole } from '../../data/entities'
import {
  AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR,
  AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR,
  AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR,
  AUTH_RETENTION_SCHEDULE_KEY,
  AUTH_SESSIONS_RETENTION_ENV_VAR,
} from '../../lib/retention'
import { hashAuthToken } from '../../lib/tokenHash'
import { Migration20261214223000_auth_retention_indexes } from '../../migrations/Migration20261214223000_auth_retention_indexes'
import { AuthService } from '../../services/authService'
import { setup as authSetup } from '../../setup'
import authRetentionHandle, { handleAuthRetentionPruneJob } from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000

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
    id: `pg-auth-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-AUTH-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    sessions: process.env[AUTH_SESSIONS_RETENTION_ENV_VAR],
    resets: process.env[AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR],
    loginTokens: process.env[AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR],
    emailChangeRequests: process.env[AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR],
    msgTokens: process.env[MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR],
    encryption: process.env.TENANT_DATA_ENCRYPTION,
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
      jobId: `pg-auth-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedTenant(label: string) {
    const f = fork()
    const now = new Date()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const roleId = randomUUID()
    const messageId = randomUUID()

    await f.execute(
      'insert into tenants (id, name, is_active, created_at, updated_at) values (?, ?, true, ?, ?)',
      [tenantId, `pg-ret-${label}-${tenantId.slice(0, 8)}`, now, now],
    )
    await f.execute(
      `insert into organizations
        (id, tenant_id, name, is_active, depth, ancestor_ids, child_ids, descendant_ids, created_at, updated_at)
       values (?, ?, ?, true, 0, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, ?, ?)`,
      [organizationId, tenantId, `pg-ret-org-${label}`, now, now],
    )
    await f.execute(
      `insert into users (id, tenant_id, organization_id, email, name, is_confirmed, kind, created_at, updated_at)
       values (?, ?, ?, ?, ?, true, 'human', ?, ?)`,
      [userId, tenantId, organizationId, `fixture-${label}-${userId.slice(0, 8)}@example.invalid`, `Fixture ${label}`, now, now],
    )
    await f.execute(
      'insert into roles (id, name, tenant_id, min_active_holders, created_at, updated_at) values (?, ?, ?, 0, ?, ?)',
      [roleId, `role-${label}-${roleId.slice(0, 8)}`, tenantId, now, now],
    )
    await f.execute(
      'insert into user_roles (id, user_id, role_id, created_at) values (?, ?, ?, ?)',
      [randomUUID(), userId, roleId, now],
    )
    await f.execute(
      `insert into messages
        (id, type, sender_user_id, subject, body, body_format, priority, status, is_draft, send_via_email, tenant_id, organization_id, created_at, updated_at)
       values (?, 'default', ?, ?, 'Fixture body', 'text', 'normal', 'sent', false, false, ?, ?, ?, ?)`,
      [messageId, userId, `Fixture msg ${label}`, tenantId, organizationId, now, now],
    )

    return { tenantId, organizationId, userId, roleId, messageId }
  }

  async function insertSession(input: {
    userId: string
    rawToken: string
    expiresAt: Date
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      'insert into sessions (id, user_id, token, expires_at, created_at, deleted_at) values (?, ?, ?, ?, ?, ?)',
      [id, input.userId, hashAuthToken(input.rawToken), input.expiresAt, new Date(), input.deletedAt ?? null],
    )
    return id
  }

  async function insertReset(input: {
    userId: string
    rawToken: string
    expiresAt: Date
    usedAt?: Date | null
    deletedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      'insert into password_resets (id, user_id, token, expires_at, used_at, created_at, deleted_at) values (?, ?, ?, ?, ?, ?, ?)',
      [id, input.userId, hashAuthToken(input.rawToken), input.expiresAt, input.usedAt ?? null, new Date(), input.deletedAt ?? null],
    )
    return id
  }

  async function insertMsgToken(input: {
    messageId: string
    recipientUserId: string
    rawToken: string
    expiresAt: Date
    usedAt?: Date | null
    useCount?: number
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into message_access_tokens
        (id, message_id, recipient_user_id, token, expires_at, used_at, use_count, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.messageId,
        input.recipientUserId,
        hashAuthToken(input.rawToken),
        input.expiresAt,
        input.usedAt ?? null,
        input.useCount ?? 0,
        new Date(),
      ],
    )
    return id
  }

  async function insertLoginToken(input: {
    userId: string
    tenantId: string
    organizationId?: string | null
    rawToken: string
    expiresAt: Date
    usedAt?: Date | null
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into login_tokens
        (id, user_id, tenant_id, organization_id, token, expires_at, used_at, embedded, created_at)
       values (?, ?, ?, ?, ?, ?, ?, false, ?)`,
      [id, input.userId, input.tenantId, input.organizationId ?? null, hashAuthToken(input.rawToken), input.expiresAt, input.usedAt ?? null, new Date()],
    )
    return id
  }

  async function readIds(table: 'sessions' | 'password_resets' | 'login_tokens' | 'message_access_tokens'): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(`select id from ${table} order by id asc`)
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'auth_ret_pg_test',
        POSTGRES_USER: 'auth_ret_pg_test',
        POSTGRES_PASSWORD: 'auth_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'auth_ret_pg_test',
      user: 'auth_ret_pg_test',
      password: 'auth_ret_pg_test',
      entities: [Tenant, Organization, User, Role, UserRole, Session, PasswordReset, LoginToken, EmailChangeRequest, Message, MessageRecipient, MessageAccessToken],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[AUTH_SESSIONS_RETENTION_ENV_VAR]
    delete process.env[AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]
    delete process.env[AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR]
    delete process.env[AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR]
    delete process.env[MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from message_access_tokens')
    await f.execute('delete from message_recipients')
    await f.execute('delete from messages')
    await f.execute('delete from login_tokens')
    await f.execute('delete from email_change_requests')
    await f.execute('delete from sessions')
    await f.execute('delete from password_resets')
    await f.execute('delete from user_roles')
    await f.execute('delete from roles')
    await f.execute('delete from users')
    await f.execute('delete from organizations')
    await f.execute('delete from tenants')
  })

  afterAll(async () => {
    if (savedEnv.sessions === undefined) delete process.env[AUTH_SESSIONS_RETENTION_ENV_VAR]
    else process.env[AUTH_SESSIONS_RETENTION_ENV_VAR] = savedEnv.sessions
    if (savedEnv.resets === undefined) delete process.env[AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]
    else process.env[AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR] = savedEnv.resets
    if (savedEnv.loginTokens === undefined) delete process.env[AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR]
    else process.env[AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR] = savedEnv.loginTokens
    if (savedEnv.emailChangeRequests === undefined) delete process.env[AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR]
    else process.env[AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR] = savedEnv.emailChangeRequests
    if (savedEnv.msgTokens === undefined) delete process.env[MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]
    else process.env[MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR] = savedEnv.msgTokens
    if (savedEnv.encryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = savedEnv.encryption

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old eligible auth and message credentials across two tenants, preserves live auth and grace rows, and stays idempotent on rerun', async () => {
    const tenantA = await seedTenant('a')
    const tenantB = await seedTenant('b')
    const now = Date.now()
    const pastWindow = new Date(now - DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 3 * DAY_MS)
    const insideWindow = new Date(now - DAY_MS + HOUR_MS)
    const futureExpiry = new Date(now + 2 * DAY_MS)

    const seedPerTenant = async (t: typeof tenantA, tag: string) => {
      const liveSessionToken = `pg-live-sess-${tag}-${randomUUID()}`
      const liveResetToken = `pg-live-rst-${tag}-${randomUUID()}`

      await insertSession({ userId: t.userId, rawToken: `exp-old-${tag}`, expiresAt: pastWindow })
      await insertSession({ userId: t.userId, rawToken: `rev-old-${tag}`, expiresAt: futureExpiry, deletedAt: pastWindow })
      const liveSession = await insertSession({ userId: t.userId, rawToken: liveSessionToken, expiresAt: futureExpiry })
      const expYoungSession = await insertSession({ userId: t.userId, rawToken: `exp-yng-${tag}`, expiresAt: insideWindow })
      const revYoungSession = await insertSession({ userId: t.userId, rawToken: `rev-yng-${tag}`, expiresAt: futureExpiry, deletedAt: insideWindow })

      await insertReset({ userId: t.userId, rawToken: `used-old-${tag}`, expiresAt: futureExpiry, usedAt: pastWindow })
      await insertReset({ userId: t.userId, rawToken: `exp-old-r-${tag}`, expiresAt: pastWindow })
      await insertReset({ userId: t.userId, rawToken: `del-old-r-${tag}`, expiresAt: futureExpiry, deletedAt: olderStill })
      const liveReset = await insertReset({ userId: t.userId, rawToken: liveResetToken, expiresAt: futureExpiry })
      const usedYoungReset = await insertReset({ userId: t.userId, rawToken: `used-yng-r-${tag}`, expiresAt: olderStill, usedAt: insideWindow })
      const expYoungReset = await insertReset({ userId: t.userId, rawToken: `exp-yng-r-${tag}`, expiresAt: insideWindow })
      const delYoungReset = await insertReset({ userId: t.userId, rawToken: `del-yng-r-${tag}`, expiresAt: futureExpiry, deletedAt: insideWindow })

      await insertLoginToken({ userId: t.userId, tenantId: t.tenantId, organizationId: t.organizationId, rawToken: `used-old-lt-${tag}`, expiresAt: futureExpiry, usedAt: pastWindow })
      await insertLoginToken({ userId: t.userId, tenantId: t.tenantId, organizationId: t.organizationId, rawToken: `exp-old-lt-${tag}`, expiresAt: pastWindow })
      const liveLoginToken = await insertLoginToken({ userId: t.userId, tenantId: t.tenantId, organizationId: t.organizationId, rawToken: `live-lt-${tag}`, expiresAt: futureExpiry })
      const usedYoungLoginToken = await insertLoginToken({ userId: t.userId, tenantId: t.tenantId, organizationId: t.organizationId, rawToken: `used-yng-lt-${tag}`, expiresAt: olderStill, usedAt: insideWindow })
      const expYoungLoginToken = await insertLoginToken({ userId: t.userId, tenantId: t.tenantId, organizationId: t.organizationId, rawToken: `exp-yng-lt-${tag}`, expiresAt: insideWindow })

      await insertMsgToken({ messageId: t.messageId, recipientUserId: t.userId, rawToken: `exp-old-m-${tag}`, expiresAt: pastWindow })
      const liveMsgToken = await insertMsgToken({ messageId: t.messageId, recipientUserId: t.userId, rawToken: `live-m-${tag}`, expiresAt: futureExpiry })
      const liveUsedMsgToken = await insertMsgToken({ messageId: t.messageId, recipientUserId: t.userId, rawToken: `live-used-m-${tag}`, expiresAt: futureExpiry, usedAt: olderStill, useCount: 1 })
      const expYoungMsgToken = await insertMsgToken({ messageId: t.messageId, recipientUserId: t.userId, rawToken: `exp-yng-m-${tag}`, expiresAt: insideWindow })

      return {
        liveSessionToken,
        liveResetToken,
        liveSession,
        liveMsgToken,
        keptSessions: [liveSession, expYoungSession, revYoungSession],
        keptResets: [liveReset, usedYoungReset, expYoungReset, delYoungReset],
        keptLoginTokens: [liveLoginToken, usedYoungLoginToken, expYoungLoginToken],
        keptMsgTokens: [liveMsgToken, liveUsedMsgToken, expYoungMsgToken],
      }
    }

    const a = await seedPerTenant(tenantA, 'a')
    const b = await seedPerTenant(tenantB, 'b')
    const ctx = makeContext()

    // Cross-module payload isolation.
    await authRetentionHandle(makeJob({ module: 'messages' }), ctx)
    await messagesRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readIds('sessions')).toHaveLength(10)
    expect(await readIds('password_resets')).toHaveLength(14)
    expect(await readIds('message_access_tokens')).toHaveLength(8)

    // Execute both module handlers.
    await authRetentionHandle(makeJob({ module: 'auth' }), ctx)
    await messagesRetentionHandle(makeJob({ module: 'messages' }), ctx)

    const expectedSessions = [...a.keptSessions, ...b.keptSessions].sort()
    const expectedResets = [...a.keptResets, ...b.keptResets].sort()
    const expectedLoginTokens = [...a.keptLoginTokens, ...b.keptLoginTokens].sort()
    const expectedMsgTokens = [...a.keptMsgTokens, ...b.keptMsgTokens].sort()

    expect(await readIds('sessions')).toEqual(expectedSessions)
    expect(await readIds('password_resets')).toEqual(expectedResets)
    expect(await readIds('login_tokens')).toEqual(expectedLoginTokens)
    expect(await readIds('message_access_tokens')).toEqual(expectedMsgTokens)

    // Live auth continues working in both tenants.
    const authService = new AuthService(fork())
    const refreshedA = await authService.refreshFromSessionToken(a.liveSessionToken)
    const refreshedB = await authService.refreshFromSessionToken(b.liveSessionToken)
    expect(refreshedA?.user.id).toBe(tenantA.userId)
    expect(refreshedA?.session.id).toBe(a.liveSession)
    expect(refreshedB?.user.id).toBe(tenantB.userId)
    expect(refreshedB?.session.id).toBe(b.liveSession)
    expect(await authService.isPasswordResetTokenValid(a.liveResetToken)).toBe(true)
    expect(await authService.isPasswordResetTokenValid(b.liveResetToken)).toBe(true)

    // Unexpired message access tokens remain consumable.
    expect(await consumeMessageAccessToken(fork(), a.liveMsgToken)).toEqual({ ok: true })
    expect(await consumeMessageAccessToken(fork(), b.liveMsgToken)).toEqual({ ok: true })

    // Second run changes nothing.
    const authSecond = await handleAuthRetentionPruneJob(
      makeJob({ module: 'auth', tenantId: null, organizationId: null, _idempotencyKey: 'rerun-auth' }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    const msgSecond = await handleMessagesRetentionPruneJob(
      makeJob({ module: 'messages', tenantId: null, organizationId: null, _idempotencyKey: 'rerun-msg' }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(authSecond?.totalAffected).toBe(0)
    expect(msgSecond?.totalAffected).toBe(0)
    expect(await readIds('sessions')).toEqual(expectedSessions)
    expect(await readIds('password_resets')).toEqual(expectedResets)
    expect(await readIds('login_tokens')).toEqual(expectedLoginTokens)
    expect(await readIds('message_access_tokens')).toEqual(expectedMsgTokens)
  })

  it('honors 0 opt-off independently for sessions, password_resets, login_tokens, email_change_requests, and message_access_tokens', async () => {
    process.env[AUTH_SESSIONS_RETENTION_ENV_VAR] = '0'
    process.env[AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR] = '0'
    process.env[AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR] = '0'
    process.env[AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR] = '0'
    process.env[MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR] = '0'

    const tenantA = await seedTenant('opt-a')
    const tenantB = await seedTenant('opt-b')
    const oldAt = new Date(Date.now() - 10 * DAY_MS)

    const sessionIds = [
      await insertSession({ userId: tenantA.userId, rawToken: 'opt-s-a', expiresAt: oldAt }),
      await insertSession({ userId: tenantB.userId, rawToken: 'opt-s-b', expiresAt: oldAt }),
    ].sort()
    const resetIds = [
      await insertReset({ userId: tenantA.userId, rawToken: 'opt-r-a', expiresAt: oldAt, usedAt: oldAt }),
      await insertReset({ userId: tenantB.userId, rawToken: 'opt-r-b', expiresAt: oldAt, usedAt: oldAt }),
    ].sort()
    const loginTokenIds = [
      await insertLoginToken({ userId: tenantA.userId, tenantId: tenantA.tenantId, rawToken: 'opt-lt-a', expiresAt: oldAt, usedAt: oldAt }),
      await insertLoginToken({ userId: tenantB.userId, tenantId: tenantB.tenantId, rawToken: 'opt-lt-b', expiresAt: oldAt, usedAt: oldAt }),
    ].sort()
    const msgTokenIds = [
      await insertMsgToken({ messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: 'opt-m-a', expiresAt: oldAt }),
      await insertMsgToken({ messageId: tenantB.messageId, recipientUserId: tenantB.userId, rawToken: 'opt-m-b', expiresAt: oldAt }),
    ].sort()

    const ctx = makeContext()
    const authRes = await handleAuthRetentionPruneJob(makeJob({ module: 'auth' }), ctx, { continuationQueue: null, logReport: false })
    const msgRes = await handleMessagesRetentionPruneJob(makeJob({ module: 'messages' }), ctx, { continuationQueue: null, logReport: false })

    expect(authRes?.results.every((r) => r.disabled)).toBe(true)
    expect(msgRes?.results.every((r) => r.disabled)).toBe(true)
    expect(await readIds('sessions')).toEqual(sessionIds)
    expect(await readIds('password_resets')).toEqual(resetIds)
    expect(await readIds('login_tokens')).toEqual(loginTokenIds)
    expect(await readIds('message_access_tokens')).toEqual(msgTokenIds)
  })

  it('drains bounded batches via coalesced continuations for both modules', async () => {
    const tenantA = await seedTenant('batch-a')
    const tenantB = await seedTenant('batch-b')
    const oldAt = new Date(Date.now() - 5 * DAY_MS)
    const futureAt = new Date(Date.now() + 5 * DAY_MS)

    for (let i = 0; i < 3; i += 1) {
      await insertSession({ userId: tenantA.userId, rawToken: `bs-a-${i}`, expiresAt: oldAt })
      await insertReset({ userId: tenantA.userId, rawToken: `br-a-${i}`, expiresAt: oldAt })
      await insertMsgToken({ messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: `bm-a-${i}`, expiresAt: oldAt })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertSession({ userId: tenantB.userId, rawToken: `bs-b-${i}`, expiresAt: oldAt })
      await insertReset({ userId: tenantB.userId, rawToken: `br-b-${i}`, expiresAt: oldAt })
      await insertMsgToken({ messageId: tenantB.messageId, recipientUserId: tenantB.userId, rawToken: `bm-b-${i}`, expiresAt: oldAt })
    }

    const liveSession = await insertSession({ userId: tenantA.userId, rawToken: 'bs-live', expiresAt: futureAt })
    const liveReset = await insertReset({ userId: tenantA.userId, rawToken: 'br-live', expiresAt: futureAt })
    const liveMsg = await insertMsgToken({ messageId: tenantA.messageId, recipientUserId: tenantA.userId, rawToken: 'bm-live', expiresAt: futureAt })

    const ctx = makeContext()

    const authQueued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const authQueue = { enqueue: async (payload: RetentionPrunePayload, options?: unknown) => authQueued.push({ payload, options }) }
    let res = await handleAuthRetentionPruneJob(makeJob({ module: 'auth' }), ctx, {
      batchSize: 2,
      maxBatches: 1,
      continuationQueue: authQueue,
      logReport: false,
    })
    expect(res?.hasMore).toBe(true)
    expect(res?.continuationQueued).toBe(true)
    expect(authQueued).toEqual([{ payload: { module: 'auth' }, options: { coalesce: { key: 'retention-prune:auth' } } }])
    for (let round = 0; round < 10 && authQueued.length > 0; round += 1) {
      const next = authQueued.shift()!
      await handleAuthRetentionPruneJob(makeJob(next.payload), ctx, {
        batchSize: 2,
        maxBatches: 1,
        continuationQueue: authQueue,
        logReport: false,
      })
    }
    expect(authQueued).toHaveLength(0)
    expect(await readIds('sessions')).toEqual([liveSession])
    expect(await readIds('password_resets')).toEqual([liveReset])

    const msgQueued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const msgQueue = { enqueue: async (payload: RetentionPrunePayload, options?: unknown) => msgQueued.push({ payload, options }) }
    const firstMsg = await handleMessagesRetentionPruneJob(makeJob({ module: 'messages' }), ctx, {
      batchSize: 2,
      maxBatches: 1,
      continuationQueue: msgQueue,
      logReport: false,
    })
    expect(firstMsg?.hasMore).toBe(true)
    expect(firstMsg?.continuationQueued).toBe(true)
    expect(msgQueued).toEqual([{ payload: { module: 'messages' }, options: { coalesce: { key: 'retention-prune:messages' } } }])
    for (let round = 0; round < 10 && msgQueued.length > 0; round += 1) {
      const next = msgQueued.shift()!
      await handleMessagesRetentionPruneJob(makeJob(next.payload), ctx, {
        batchSize: 2,
        maxBatches: 1,
        continuationQueue: msgQueue,
        logReport: false,
      })
    }
    expect(msgQueued).toHaveLength(0)
    expect(await readIds('message_access_tokens')).toEqual([liveMsg])
  })

  it('applies and rolls back both concurrent non-transactional index migrations cleanly', async () => {
    const authMigration = Object.create(
      Migration20261214223000_auth_retention_indexes.prototype,
    ) as Migration20261214223000_auth_retention_indexes
    const msgMigration = Object.create(
      Migration20261214223100_messages_retention_indexes.prototype,
    ) as Migration20261214223100_messages_retention_indexes

    expect(authMigration.isTransactional()).toBe(false)
    expect(msgMigration.isTransactional()).toBe(false)

    const authUp = collectMigrationSql(Migration20261214223000_auth_retention_indexes, 'up')
    const authDown = collectMigrationSql(Migration20261214223000_auth_retention_indexes, 'down')
    const msgUp = collectMigrationSql(Migration20261214223100_messages_retention_indexes, 'up')
    const msgDown = collectMigrationSql(Migration20261214223100_messages_retention_indexes, 'down')

    const expectedIndexes = [
      'sessions_expires_at_idx',
      'sessions_deleted_at_idx',
      'password_resets_expires_at_idx',
      'password_resets_used_at_idx',
      'password_resets_deleted_at_idx',
      'message_access_tokens_expires_at_idx',
    ]

    // Re-running up() on top of orm.schema.create() proves drop-first retry safety.
    for (const sql of [...authUp, ...msgUp]) {
      await fork().execute(sql)
    }

    const presentAfterUp = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})
        order by indexname asc`,
      expectedIndexes,
    )
    expect(presentAfterUp.map((r) => r.indexname)).toEqual([...expectedIndexes].sort())

    // Roll back with down(), verify all 6 indexes are removed, then restore with up().
    for (const sql of [...authDown, ...msgDown]) {
      await fork().execute(sql)
    }
    const presentAfterDown = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterDown).toEqual([])

    for (const sql of [...authUp, ...msgUp]) {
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

  it('registers system schedules idempotently from auth and messages setup without enabling disabled schedules', async () => {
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

    await authSetup.seedDefaults?.({ container, em: fork(), tenantId: randomUUID(), organizationId: randomUUID() } as never)
    await messagesSetup.seedDefaults?.({ container, em: fork(), tenantId: randomUUID(), organizationId: randomUUID() } as never)

    const authId = stableScheduleUuid(AUTH_RETENTION_SCHEDULE_KEY)
    const msgId = stableScheduleUuid(MESSAGES_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(authId)?.isEnabled).toBe(true)
    expect(schedules.get(msgId)?.isEnabled).toBe(true)

    schedules.get(authId)!.isEnabled = false
    schedules.get(msgId)!.isEnabled = false

    await authSetup.seedDefaults?.({ container, em: fork(), tenantId: randomUUID(), organizationId: randomUUID() } as never)
    await messagesSetup.seedDefaults?.({ container, em: fork(), tenantId: randomUUID(), organizationId: randomUUID() } as never)

    expect(schedules.get(authId)?.isEnabled).toBe(false)
    expect(schedules.get(msgId)?.isEnabled).toBe(false)
  })
})
