import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { StartedTestContainer } from 'testcontainers'
import { MfaRecoveryCode, MfaVerificationState, UserMfaMethod } from '../../data/entities'
import { emitSecurityEvent } from '../../events'
import { MfaAdminService } from '../MfaAdminService'
import { MfaEnforcementService } from '../MfaEnforcementService'

jest.mock('../../events', () => ({ emitSecurityEvent: jest.fn(async () => undefined) }))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('MfaAdminService reset on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'mfa_admin_test', POSTGRES_USER: 'mfa_test', POSTGRES_PASSWORD: 'mfa_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      entities: [User, MfaRecoveryCode, MfaVerificationState, UserMfaMethod],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'mfa_test',
      password: 'mfa_test',
      dbName: 'mfa_admin_test',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  test('clears only the authorized user’s current-tenant verification state with the reset', async () => {
    if (!orm) throw new Error('[internal] Test database not initialized')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const target = { userId, tenantId }
    const historicalTarget = { userId, tenantId: randomUUID() }
    const otherUser = { userId: randomUUID(), tenantId }
    const lockedUntil = new Date(Date.now() + 60_000)
    const state = { attempts: 5, lockedUntil, resetAt: lockedUntil }
    em.persist([
      em.create(User, { id: userId, tenantId, organizationId, email: 'mfa-reset@example.test' }),
      em.create(UserMfaMethod, { ...target, organizationId, type: 'totp' }),
      em.create(MfaRecoveryCode, { ...target, codeHash: 'test-recovery-code-hash' }),
      em.create(MfaVerificationState, { ...target, ...state }),
      em.create(MfaVerificationState, { ...historicalTarget, ...state }),
      em.create(MfaVerificationState, { ...otherUser, ...state }),
    ])
    await em.flush()
    em.clear()

    const service = new MfaAdminService(em, new MfaEnforcementService(em))
    await service.resetUserMfa(randomUUID(), userId, 'Test administrative reset', { tenantId, organizationId })

    const persisted = orm.em.fork()
    await expect(persisted.findOne(MfaVerificationState, target)).resolves.toBeNull()
    await expect(persisted.findOne(MfaVerificationState, historicalTarget)).resolves.toMatchObject(state)
    await expect(persisted.findOne(MfaVerificationState, otherUser)).resolves.toMatchObject(state)
    await expect(persisted.findOne(UserMfaMethod, target)).resolves.toMatchObject({
      isActive: false, deletedAt: expect.any(Date),
    })
    await expect(persisted.findOne(MfaRecoveryCode, target)).resolves.toMatchObject({
      isUsed: true, usedAt: expect.any(Date),
    })
    expect(emitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.reset',
      expect.objectContaining({ targetUserId: userId, tenantId, methodCount: 1, recoveryCodesInvalidated: 1 }),
      { tenantId, organizationId },
    )
  })

  test('waits for the verification transaction before clearing its new state', async () => {
    if (!orm) throw new Error('[internal] Test database not initialized')
    const em = orm.em.fork()
    const userId = randomUUID()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const target = { userId, tenantId }
    em.persist(em.create(User, { id: userId, tenantId, organizationId, email: 'mfa-reset-overlap@example.test' }))
    await em.flush()
    expect(await em.count(MfaVerificationState, target)).toBe(0)

    const verification = orm.em.fork()
    await verification.begin()
    let resetResult: Promise<PromiseSettledResult<void>[]> | undefined
    try {
      await verification.execute(
        'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
        [`security:mfa:${tenantId}:${userId}`],
      )
      const [verificationProcess] = await verification.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      const resetEm = orm.em.fork()
      const service = new MfaAdminService(resetEm, new MfaEnforcementService(resetEm))
      resetResult = Promise.allSettled([
        service.resetUserMfa(randomUUID(), userId, 'Test concurrent reset', { tenantId, organizationId }),
      ])

      const deadline = Date.now() + 5_000
      let blocked = false
      while (!blocked && Date.now() < deadline) {
        const [waiter] = await em.execute<Array<{ blocked: boolean }>>(
          "select exists(select 1 from pg_stat_activity where wait_event_type = 'Lock' and ? = any(pg_blocking_pids(pid))) as blocked",
          [verificationProcess.pid],
        )
        blocked = waiter.blocked
        if (!blocked) await delay(20)
      }
      expect(blocked).toBe(true)

      const resetAt = new Date(Date.now() + 60_000)
      verification.persist(verification.create(MfaVerificationState, { ...target, attempts: 1, resetAt }))
      await verification.commit()

      expect(await resetResult).toEqual([{ status: 'fulfilled', value: undefined }])
      await expect(orm.em.fork().findOne(MfaVerificationState, target)).resolves.toBeNull()
    } finally {
      if (verification.isInTransaction()) await verification.rollback()
      await resetResult
    }
  })
})
