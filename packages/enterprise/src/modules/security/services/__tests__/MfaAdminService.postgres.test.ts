import { randomUUID } from 'node:crypto'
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
    )
  })
})
