import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
  CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY,
  CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY,
  CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV,
  CUSTOMER_USER_INVITATIONS_RETENTION_ENV,
  CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV,
  CUSTOMER_USER_SESSIONS_RETENTION_ENV,
  registerCustomerAccountsRetentionSchedules,
} from '../lib/retention'
import { hashToken } from '../lib/tokenGenerator'
import { CustomerSessionService } from '../services/customerSessionService'
import { CustomerTokenService } from '../services/customerTokenService'
import cleanupExpiredSessions from '../workers/cleanupExpiredSessions'
import cleanupExpiredTokens from '../workers/cleanupExpiredTokens'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [async ({}, use) => {
    await bootstrapFromAppRoot(runtimeAppRoot)
    await use(createRequestContainer)
  }, { scope: 'worker', timeout: 150_000 }],
})

type PgClient = InstanceType<typeof Client>

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('[internal] DATABASE_URL is required for TC-CUSTOMER-ACCOUNTS-RET-001')
  }
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function withEnvOverrides<T>(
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

type WorkerHandler = (
  job: QueuedJob,
  ctx: JobContext & { resolve: <T = unknown>(name: string) => T },
) => Promise<void>

async function invokeWorker(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  handler: WorkerHandler,
  queueName: string,
  payload: unknown = {},
): Promise<void> {
  const job: QueuedJob = {
    id: randomUUID(),
    payload,
    createdAt: new Date().toISOString(),
  }
  const ctx: JobContext & { resolve: <T = unknown>(name: string) => T } = {
    jobId: job.id,
    attemptNumber: 1,
    queueName,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
  await handler(job, ctx)
}

interface TenantFixtures {
  tenantId: string
  organizationId: string
  activeUserId: string
  emailChangedUserId: string
  stalePendingUserId: string
  freshPendingUserId: string
  sessions: {
    oldExpiredId: string
    oldRevokedId: string
    youngExpiredId: string
    youngRevokedId: string
    liveId: string
    liveRawToken: string
  }
  emailVerifications: {
    oldExpiredId: string
    oldUsedId: string
    youngExpiredId: string
    youngUsedId: string
    liveEmailChangeId: string
    liveEmailChangeRawToken: string
    liveMagicLinkId: string
  }
  passwordResets: {
    oldExpiredId: string
    oldUsedId: string
    youngExpiredId: string
    youngUsedId: string
    liveId: string
    liveRawToken: string
  }
  invitations: {
    oldAcceptedId: string
    oldCancelledId: string
    oldExpiredId: string
    youngAcceptedId: string
    youngCancelledId: string
    youngExpiredId: string
    livePendingId: string
  }
}

async function seedTenantFixtures(
  client: PgClient,
  label: string,
  now: Date,
): Promise<TenantFixtures> {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const suffix = randomUUID().slice(0, 8)
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs)

  const insertUser = async (opts: {
    email: string
    emailVerifiedAt: Date | null
    lastLoginAt: Date | null
    sessionsRevokedAt: Date | null
    createdAt: Date
    passwordHash?: string | null
  }): Promise<string> => {
    const id = randomUUID()
    await client.query(
      `insert into customer_users
        (id, tenant_id, organization_id, email, email_hash, password_hash, display_name,
         email_verified_at, failed_login_attempts, last_login_at, sessions_revoked_at,
         is_active, created_at, updated_at, deleted_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $10, true, $11, $11, null)`,
      [
        id,
        tenantId,
        organizationId,
        opts.email,
        hashForLookup(opts.email),
        opts.passwordHash ?? 'hashed-password-placeholder',
        `${label} User`,
        opts.emailVerifiedAt,
        opts.lastLoginAt,
        opts.sessionsRevokedAt,
        opts.createdAt,
      ],
    )
    return id
  }

  const activeUserId = await insertUser({
    email: `ret-active-${label}-${suffix}@test.local`,
    emailVerifiedAt: at(-5 * DAY_MS),
    lastLoginAt: at(-1 * DAY_MS),
    sessionsRevokedAt: null,
    createdAt: at(-10 * DAY_MS),
  })
  // WP12 admin email-change state: unverified, never logged in, old createdAt,
  // but sessions_revoked_at IS NOT NULL — must NOT be retired as a stale pending signup.
  const emailChangedUserId = await insertUser({
    email: `ret-email-changed-${label}-${suffix}@test.local`,
    emailVerifiedAt: null,
    lastLoginAt: null,
    sessionsRevokedAt: at(-1 * HOUR_MS),
    createdAt: at(-5 * DAY_MS),
  })
  const stalePendingUserId = await insertUser({
    email: `ret-stale-pending-${label}-${suffix}@test.local`,
    emailVerifiedAt: null,
    lastLoginAt: null,
    sessionsRevokedAt: null,
    createdAt: at(-30 * HOUR_MS),
  })
  const freshPendingUserId = await insertUser({
    email: `ret-fresh-pending-${label}-${suffix}@test.local`,
    emailVerifiedAt: null,
    lastLoginAt: null,
    sessionsRevokedAt: null,
    createdAt: at(-2 * HOUR_MS),
  })

  const insertSession = async (opts: {
    rawToken: string
    expiresAt: Date
    deletedAt: Date | null
  }): Promise<string> => {
    const id = randomUUID()
    await client.query(
      `insert into customer_user_sessions
        (id, user_id, token_hash, expires_at, created_at, deleted_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [id, activeUserId, hashToken(opts.rawToken), opts.expiresAt, at(-5 * DAY_MS), opts.deletedAt],
    )
    return id
  }

  const liveSessionRawToken = `live-session-${label}-${randomUUID()}`
  const sessions = {
    oldExpiredId: await insertSession({
      rawToken: `old-exp-session-${label}-${randomUUID()}`,
      expiresAt: at(-2 * DAY_MS),
      deletedAt: null,
    }),
    oldRevokedId: await insertSession({
      rawToken: `old-rev-session-${label}-${randomUUID()}`,
      expiresAt: at(20 * DAY_MS),
      deletedAt: at(-2 * DAY_MS),
    }),
    youngExpiredId: await insertSession({
      rawToken: `young-exp-session-${label}-${randomUUID()}`,
      expiresAt: at(-12 * HOUR_MS),
      deletedAt: null,
    }),
    youngRevokedId: await insertSession({
      rawToken: `young-rev-session-${label}-${randomUUID()}`,
      expiresAt: at(20 * DAY_MS),
      deletedAt: at(-12 * HOUR_MS),
    }),
    liveId: await insertSession({
      rawToken: liveSessionRawToken,
      expiresAt: at(20 * DAY_MS),
      deletedAt: null,
    }),
    liveRawToken: liveSessionRawToken,
  }

  const insertEmailVerification = async (opts: {
    userId: string
    rawToken: string
    purpose: 'email_verification' | 'magic_link'
    expiresAt: Date
    usedAt: Date | null
  }): Promise<string> => {
    const id = randomUUID()
    await client.query(
      `insert into customer_user_email_verifications
        (id, user_id, token, purpose, expires_at, used_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, opts.userId, hashToken(opts.rawToken), opts.purpose, opts.expiresAt, opts.usedAt, at(-5 * DAY_MS)],
    )
    return id
  }

  const liveEmailChangeRawToken = `live-verify-${label}-${randomUUID()}`
  const emailVerifications = {
    oldExpiredId: await insertEmailVerification({
      userId: activeUserId,
      rawToken: `old-exp-verify-${label}-${randomUUID()}`,
      purpose: 'email_verification',
      expiresAt: at(-2 * DAY_MS),
      usedAt: null,
    }),
    oldUsedId: await insertEmailVerification({
      userId: activeUserId,
      rawToken: `old-used-magic-${label}-${randomUUID()}`,
      purpose: 'magic_link',
      expiresAt: at(-2 * DAY_MS),
      usedAt: at(-2 * DAY_MS),
    }),
    youngExpiredId: await insertEmailVerification({
      userId: activeUserId,
      rawToken: `young-exp-verify-${label}-${randomUUID()}`,
      purpose: 'email_verification',
      expiresAt: at(-12 * HOUR_MS),
      usedAt: null,
    }),
    youngUsedId: await insertEmailVerification({
      userId: activeUserId,
      rawToken: `young-used-magic-${label}-${randomUUID()}`,
      purpose: 'magic_link',
      expiresAt: at(5 * 60 * 1000),
      usedAt: at(-12 * HOUR_MS),
    }),
    liveEmailChangeId: await insertEmailVerification({
      userId: emailChangedUserId,
      rawToken: liveEmailChangeRawToken,
      purpose: 'email_verification',
      expiresAt: at(23 * HOUR_MS),
      usedAt: null,
    }),
    liveEmailChangeRawToken,
    liveMagicLinkId: await insertEmailVerification({
      userId: activeUserId,
      rawToken: `live-magic-${label}-${randomUUID()}`,
      purpose: 'magic_link',
      expiresAt: at(10 * 60 * 1000),
      usedAt: null,
    }),
  }

  const insertPasswordReset = async (opts: {
    rawToken: string
    expiresAt: Date
    usedAt: Date | null
  }): Promise<string> => {
    const id = randomUUID()
    await client.query(
      `insert into customer_user_password_resets
        (id, user_id, token, expires_at, used_at, created_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [id, activeUserId, hashToken(opts.rawToken), opts.expiresAt, opts.usedAt, at(-5 * DAY_MS)],
    )
    return id
  }

  const liveResetRawToken = `live-reset-${label}-${randomUUID()}`
  const passwordResets = {
    oldExpiredId: await insertPasswordReset({
      rawToken: `old-exp-reset-${label}-${randomUUID()}`,
      expiresAt: at(-2 * DAY_MS),
      usedAt: null,
    }),
    oldUsedId: await insertPasswordReset({
      rawToken: `old-used-reset-${label}-${randomUUID()}`,
      expiresAt: at(-2 * DAY_MS),
      usedAt: at(-2 * DAY_MS),
    }),
    youngExpiredId: await insertPasswordReset({
      rawToken: `young-exp-reset-${label}-${randomUUID()}`,
      expiresAt: at(-12 * HOUR_MS),
      usedAt: null,
    }),
    youngUsedId: await insertPasswordReset({
      rawToken: `young-used-reset-${label}-${randomUUID()}`,
      expiresAt: at(30 * 60 * 1000),
      usedAt: at(-12 * HOUR_MS),
    }),
    liveId: await insertPasswordReset({
      rawToken: liveResetRawToken,
      expiresAt: at(45 * 60 * 1000),
      usedAt: null,
    }),
    liveRawToken: liveResetRawToken,
  }

  const insertInvitation = async (opts: {
    tag: string
    expiresAt: Date
    acceptedAt: Date | null
    cancelledAt: Date | null
  }): Promise<string> => {
    const id = randomUUID()
    const email = `ret-invite-${opts.tag}-${label}-${suffix}@test.local`
    await client.query(
      `insert into customer_user_invitations
        (id, tenant_id, organization_id, email, email_hash, token, expires_at,
         accepted_at, cancelled_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        tenantId,
        organizationId,
        email,
        hashForLookup(email),
        hashToken(`invite-${opts.tag}-${label}-${randomUUID()}`),
        opts.expiresAt,
        opts.acceptedAt,
        opts.cancelledAt,
        at(-5 * DAY_MS),
      ],
    )
    return id
  }

  const invitations = {
    oldAcceptedId: await insertInvitation({
      tag: 'old-accepted',
      expiresAt: at(2 * DAY_MS),
      acceptedAt: at(-2 * DAY_MS),
      cancelledAt: null,
    }),
    oldCancelledId: await insertInvitation({
      tag: 'old-cancelled',
      expiresAt: at(2 * DAY_MS),
      acceptedAt: null,
      cancelledAt: at(-2 * DAY_MS),
    }),
    oldExpiredId: await insertInvitation({
      tag: 'old-expired',
      expiresAt: at(-2 * DAY_MS),
      acceptedAt: null,
      cancelledAt: null,
    }),
    youngAcceptedId: await insertInvitation({
      tag: 'young-accepted',
      expiresAt: at(2 * DAY_MS),
      acceptedAt: at(-6 * HOUR_MS),
      cancelledAt: null,
    }),
    youngCancelledId: await insertInvitation({
      tag: 'young-cancelled',
      expiresAt: at(2 * DAY_MS),
      acceptedAt: null,
      cancelledAt: at(-6 * HOUR_MS),
    }),
    youngExpiredId: await insertInvitation({
      tag: 'young-expired',
      expiresAt: at(-6 * HOUR_MS),
      acceptedAt: null,
      cancelledAt: null,
    }),
    livePendingId: await insertInvitation({
      tag: 'live-pending',
      expiresAt: at(2 * DAY_MS),
      acceptedAt: null,
      cancelledAt: null,
    }),
  }

  return {
    tenantId,
    organizationId,
    activeUserId,
    emailChangedUserId,
    stalePendingUserId,
    freshPendingUserId,
    sessions,
    emailVerifications,
    passwordResets,
    invitations,
  }
}

async function cleanupTenantFixtures(tenantIds: string[]): Promise<void> {
  if (tenantIds.length === 0) return
  await withDatabase(async (client) => {
    await client.query(
      `delete from customer_user_sessions
       where user_id in (select id from customer_users where tenant_id = any($1::uuid[]))`,
      [tenantIds],
    )
    await client.query(
      `delete from customer_user_email_verifications
       where user_id in (select id from customer_users where tenant_id = any($1::uuid[]))`,
      [tenantIds],
    )
    await client.query(
      `delete from customer_user_password_resets
       where user_id in (select id from customer_users where tenant_id = any($1::uuid[]))`,
      [tenantIds],
    )
    await client.query(
      'delete from customer_user_invitations where tenant_id = any($1::uuid[])',
      [tenantIds],
    )
    await client.query(
      'delete from customer_users where tenant_id = any($1::uuid[])',
      [tenantIds],
    )
  })
}

async function queryPresentIds(
  client: PgClient,
  table: string,
  ids: string[],
): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    `select id from "${table}" where id = any($1::uuid[]) order by id asc`,
    [ids],
  )
  return result.rows.map((row) => row.id)
}

test.describe('TC-CUSTOMER-ACCOUNTS-RET-001: customer_accounts operational retention pruners', () => {
  test('prunes old eligible rows across two tenants, preserves 1-day grace/ineligible/email-change state and live credentials, and is idempotent', async ({ appRuntime }) => {
    test.slow()
    const now = new Date()
    const tenantIds: string[] = []

    try {
      const [tenantA, tenantB] = await withDatabase(async (client) => [
        await seedTenantFixtures(client, 'a', now),
        await seedTenantFixtures(client, 'b', now),
      ])
      tenantIds.push(tenantA.tenantId, tenantB.tenantId)

      await withEnvOverrides(
        {
          [CUSTOMER_USER_SESSIONS_RETENTION_ENV]: undefined,
          [CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV]: undefined,
          [CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV]: undefined,
          [CUSTOMER_USER_INVITATIONS_RETENTION_ENV]: undefined,
        },
        async () => {
          const container = await appRuntime()
          try {
            // First pass: system {} payload
            await invokeWorker(container, cleanupExpiredSessions, CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE, {})
            await invokeWorker(container, cleanupExpiredTokens, CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE, {})

            const assertTenantState = async (fixture: TenantFixtures) => {
              await withDatabase(async (client) => {
                const allSessionIds = [
                  fixture.sessions.oldExpiredId,
                  fixture.sessions.oldRevokedId,
                  fixture.sessions.youngExpiredId,
                  fixture.sessions.youngRevokedId,
                  fixture.sessions.liveId,
                ]
                expect(await queryPresentIds(client, 'customer_user_sessions', allSessionIds)).toEqual(
                  [
                    fixture.sessions.youngExpiredId,
                    fixture.sessions.youngRevokedId,
                    fixture.sessions.liveId,
                  ].sort(),
                )

                const allVerificationIds = [
                  fixture.emailVerifications.oldExpiredId,
                  fixture.emailVerifications.oldUsedId,
                  fixture.emailVerifications.youngExpiredId,
                  fixture.emailVerifications.youngUsedId,
                  fixture.emailVerifications.liveEmailChangeId,
                  fixture.emailVerifications.liveMagicLinkId,
                ]
                expect(
                  await queryPresentIds(client, 'customer_user_email_verifications', allVerificationIds),
                ).toEqual(
                  [
                    fixture.emailVerifications.youngExpiredId,
                    fixture.emailVerifications.youngUsedId,
                    fixture.emailVerifications.liveEmailChangeId,
                    fixture.emailVerifications.liveMagicLinkId,
                  ].sort(),
                )

                const allResetIds = [
                  fixture.passwordResets.oldExpiredId,
                  fixture.passwordResets.oldUsedId,
                  fixture.passwordResets.youngExpiredId,
                  fixture.passwordResets.youngUsedId,
                  fixture.passwordResets.liveId,
                ]
                expect(
                  await queryPresentIds(client, 'customer_user_password_resets', allResetIds),
                ).toEqual(
                  [
                    fixture.passwordResets.youngExpiredId,
                    fixture.passwordResets.youngUsedId,
                    fixture.passwordResets.liveId,
                  ].sort(),
                )

                const allInvitationIds = [
                  fixture.invitations.oldAcceptedId,
                  fixture.invitations.oldCancelledId,
                  fixture.invitations.oldExpiredId,
                  fixture.invitations.youngAcceptedId,
                  fixture.invitations.youngCancelledId,
                  fixture.invitations.youngExpiredId,
                  fixture.invitations.livePendingId,
                ]
                expect(
                  await queryPresentIds(client, 'customer_user_invitations', allInvitationIds),
                ).toEqual(
                  [
                    fixture.invitations.youngAcceptedId,
                    fixture.invitations.youngCancelledId,
                    fixture.invitations.youngExpiredId,
                    fixture.invitations.livePendingId,
                  ].sort(),
                )

                // Verify user lifecycle: WP12 email-changed user & fresh pending stay active; stale pending is retired
                const userRows = await client.query<{
                  id: string
                  is_active: boolean
                  deleted_at: Date | null
                  password_hash: string | null
                }>(
                  `select id, is_active, deleted_at, password_hash
                   from customer_users
                   where id = any($1::uuid[])`,
                  [[
                    fixture.activeUserId,
                    fixture.emailChangedUserId,
                    fixture.stalePendingUserId,
                    fixture.freshPendingUserId,
                  ]],
                )
                const byId = new Map(userRows.rows.map((row) => [row.id, row]))
                expect(byId.get(fixture.activeUserId)).toMatchObject({ is_active: true, deleted_at: null })
                expect(byId.get(fixture.emailChangedUserId)).toMatchObject({ is_active: true, deleted_at: null })
                expect(byId.get(fixture.freshPendingUserId)).toMatchObject({ is_active: true, deleted_at: null })
                expect(byId.get(fixture.stalePendingUserId)?.is_active).toBe(false)
                expect(byId.get(fixture.stalePendingUserId)?.deleted_at).toBeInstanceOf(Date)
                expect(byId.get(fixture.stalePendingUserId)?.password_hash).toBeNull()
              })
            }

            await assertTenantState(tenantA)
            await assertTenantState(tenantB)

            // Second pass (idempotency + legacy object payload compatibility): nothing else changes
            await invokeWorker(container, cleanupExpiredSessions, CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE, {
              triggeredBy: 'legacy-manual',
            })
            await invokeWorker(container, cleanupExpiredTokens, CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE, {
              triggeredBy: 'legacy-manual',
            })

            await assertTenantState(tenantA)
            await assertTenantState(tenantB)

            // Live credential controls: surviving sessions & tokens remain usable through real services
            const em = container.resolve<EntityManager>('em').fork()
            const sessionService = new CustomerSessionService(em)
            const tokenService = new CustomerTokenService(em)

            const liveSessionA = await sessionService.findByToken(tenantA.sessions.liveRawToken, tenantA.tenantId)
            expect(liveSessionA?.id).toBe(tenantA.sessions.liveId)
            const liveSessionB = await sessionService.findByToken(tenantB.sessions.liveRawToken, tenantB.tenantId)
            expect(liveSessionB?.id).toBe(tenantB.sessions.liveId)

            const verifiedEmailChangeA = await tokenService.verifyEmailToken(
              tenantA.emailVerifications.liveEmailChangeRawToken,
              'email_verification',
              tenantA.tenantId,
            )
            expect(verifiedEmailChangeA).toEqual({
              userId: tenantA.emailChangedUserId,
              tenantId: tenantA.tenantId,
              organizationId: tenantA.organizationId,
            })

            const verifiedResetB = await tokenService.verifyPasswordResetToken(
              tenantB.passwordResets.liveRawToken,
              tenantB.tenantId,
            )
            expect(verifiedResetB).toEqual({
              userId: tenantB.activeUserId,
              tenantId: tenantB.tenantId,
            })
          } finally {
            await container.dispose()
          }
        },
      )
    } finally {
      await cleanupTenantFixtures(tenantIds)
    }
  })

  test('disables operational retention pruning when env windows are set to 0', async ({ appRuntime }) => {
    test.slow()
    const now = new Date()
    const tenantIds: string[] = []

    try {
      const [tenantA, tenantB] = await withDatabase(async (client) => [
        await seedTenantFixtures(client, 'opt0a', now),
        await seedTenantFixtures(client, 'opt0b', now),
      ])
      tenantIds.push(tenantA.tenantId, tenantB.tenantId)

      await withEnvOverrides(
        {
          [CUSTOMER_USER_SESSIONS_RETENTION_ENV]: '0',
          [CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV]: '0',
          [CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV]: '0',
          [CUSTOMER_USER_INVITATIONS_RETENTION_ENV]: '0',
        },
        async () => {
          const container = await appRuntime()
          try {
            await invokeWorker(container, cleanupExpiredSessions, CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE, {})
            await invokeWorker(container, cleanupExpiredTokens, CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE, {})

            for (const fixture of [tenantA, tenantB]) {
              await withDatabase(async (client) => {
                expect(
                  await queryPresentIds(client, 'customer_user_sessions', [
                    fixture.sessions.oldExpiredId,
                    fixture.sessions.oldRevokedId,
                    fixture.sessions.liveId,
                  ]),
                ).toEqual(
                  [
                    fixture.sessions.oldExpiredId,
                    fixture.sessions.oldRevokedId,
                    fixture.sessions.liveId,
                  ].sort(),
                )

                expect(
                  await queryPresentIds(client, 'customer_user_email_verifications', [
                    fixture.emailVerifications.oldExpiredId,
                    fixture.emailVerifications.oldUsedId,
                    fixture.emailVerifications.liveEmailChangeId,
                  ]),
                ).toEqual(
                  [
                    fixture.emailVerifications.oldExpiredId,
                    fixture.emailVerifications.oldUsedId,
                    fixture.emailVerifications.liveEmailChangeId,
                  ].sort(),
                )

                expect(
                  await queryPresentIds(client, 'customer_user_password_resets', [
                    fixture.passwordResets.oldExpiredId,
                    fixture.passwordResets.oldUsedId,
                    fixture.passwordResets.liveId,
                  ]),
                ).toEqual(
                  [
                    fixture.passwordResets.oldExpiredId,
                    fixture.passwordResets.oldUsedId,
                    fixture.passwordResets.liveId,
                  ].sort(),
                )

                expect(
                  await queryPresentIds(client, 'customer_user_invitations', [
                    fixture.invitations.oldAcceptedId,
                    fixture.invitations.oldCancelledId,
                    fixture.invitations.oldExpiredId,
                    fixture.invitations.livePendingId,
                  ]),
                ).toEqual(
                  [
                    fixture.invitations.oldAcceptedId,
                    fixture.invitations.oldCancelledId,
                    fixture.invitations.oldExpiredId,
                    fixture.invitations.livePendingId,
                  ].sort(),
                )
              })
            }
          } finally {
            await container.dispose()
          }
        },
      )
    } finally {
      await cleanupTenantFixtures(tenantIds)
    }
  })

  test('registers system UTC cron schedules and preserves operator-disabled state across re-registration', async ({ appRuntime }) => {
    test.slow()
    const sessionsScheduleId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY)
    const tokensScheduleId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY)
    const container = await appRuntime()

    const hasScheduler = typeof container.hasRegistration === 'function'
      && container.hasRegistration('schedulerService')
    test.skip(!hasScheduler, 'schedulerService is not registered in this app runtime')

    let previousRows: Array<{ id: string; is_enabled: boolean }> = []
    try {
      previousRows = await withDatabase(async (client) => {
        const res = await client.query<{ id: string; is_enabled: boolean }>(
          'select id, is_enabled from scheduled_jobs where id = any($1::uuid[])',
          [[sessionsScheduleId, tokensScheduleId]],
        )
        return res.rows
      })

      const results = await registerCustomerAccountsRetentionSchedules(container)
      expect(results.every((entry) => entry.registered)).toBe(true)

      const registeredRows = await withDatabase(async (client) => {
        const res = await client.query<{
          id: string
          scope_type: string
          schedule_type: string
          schedule_value: string
          timezone: string
          target_queue: string
          target_payload: Record<string, unknown> | null
          source_type: string
          source_module: string
          is_enabled: boolean
        }>(
          `select id, scope_type, schedule_type, schedule_value, timezone,
                  target_queue, target_payload, source_type, source_module, is_enabled
           from scheduled_jobs
           where id = any($1::uuid[])`,
          [[sessionsScheduleId, tokensScheduleId]],
        )
        return new Map(res.rows.map((row) => [row.id, row]))
      })

      expect(registeredRows.get(sessionsScheduleId)).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
        target_payload: {},
        source_type: 'module',
        source_module: 'customer_accounts',
      })
      expect(registeredRows.get(tokensScheduleId)).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
        target_payload: {},
        source_type: 'module',
        source_module: 'customer_accounts',
      })

      // Operator disables sessions schedule; re-registering must preserve is_enabled = false
      await withDatabase(async (client) => {
        await client.query(
          'update scheduled_jobs set is_enabled = false where id = $1',
          [sessionsScheduleId],
        )
      })

      await registerCustomerAccountsRetentionSchedules(container)

      const afterReregister = await withDatabase(async (client) => {
        const res = await client.query<{ id: string; is_enabled: boolean }>(
          'select id, is_enabled from scheduled_jobs where id = any($1::uuid[])',
          [[sessionsScheduleId, tokensScheduleId]],
        )
        return new Map(res.rows.map((row) => [row.id, row.is_enabled]))
      })

      expect(afterReregister.get(sessionsScheduleId)).toBe(false)
    } finally {
      const previousById = new Map(previousRows.map((row) => [row.id, row.is_enabled]))
      await withDatabase(async (client) => {
        for (const id of [sessionsScheduleId, tokensScheduleId]) {
          if (previousById.has(id)) {
            await client.query(
              'update scheduled_jobs set is_enabled = $2 where id = $1',
              [id, previousById.get(id)],
            )
          } else {
            await client.query('delete from scheduled_jobs where id = $1', [id])
          }
        }
      })
      await container.dispose()
    }
  })
})
