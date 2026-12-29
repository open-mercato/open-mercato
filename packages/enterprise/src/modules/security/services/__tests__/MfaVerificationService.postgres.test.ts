import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { hash } from 'bcryptjs'
import { MikroORM } from '@mikro-orm/core'
import { MigrationRunner } from '@mikro-orm/migrations'
import { Migration20261115235522_security } from '../../migrations/Migration20261115235522_security'
import { Migration20261202120000_portal_mfa_principal } from '../../migrations/Migration20261202120000_portal_mfa_principal'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { TOTP, Secret } from 'otpauth'
import type { StartedTestContainer } from 'testcontainers'
import { EnforcementAudience, EnforcementScope, MfaChallenge, MfaChallengeStep, MfaEnforcementPolicy, MfaRecoveryCode, MfaVerificationState, PrincipalType, UserMfaMethod } from '../../data/entities'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import { TotpProvider } from '../../lib/providers/TotpProvider'
import { defaultSecurityModuleConfig } from '../../lib/security-config'
import { emitSecurityEvent } from '../../events'
import { MfaVerificationService } from '../MfaVerificationService'
import { MfaService } from '../MfaService'
import type { MfaEnforcementService } from '../MfaEnforcementService'

jest.mock('../../events', () => ({ emitSecurityEvent: jest.fn(async () => undefined) }))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const SECRET = 'JBSWY3DPEHPK3PXP'
const config = {
  ...defaultSecurityModuleConfig,
  mfa: { ...defaultSecurityModuleConfig.mfa, maxAttempts: 3 },
}

describeWithPostgres('MFA verification PostgreSQL persistence and concurrency', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined
  const statements: string[] = []

  const manager = () => {
    if (!orm) throw new Error('[internal] Test database not initialized')
    return orm.em.fork()
  }
  const createService = (em: EntityManager = manager(), provider = new TotpProvider(config, 'test-setup-secret')) => {
    const registry = new MfaProviderRegistry()
    registry.register(provider)
    return new MfaVerificationService(em, registry, {} as MfaService, {
      getEffectivePolicyForUser: async () => null,
    } as unknown as MfaEnforcementService, config)
  }
  const fixture = async () => {
    const em = manager()
    const userId = randomUUID()
    const tenantId = randomUUID()
    const method = em.create(UserMfaMethod, {
      userId, tenantId, type: 'totp', secret: SECRET, providerMetadata: {}, isActive: true,
      createdAt: new Date(), updatedAt: new Date(),
    })
    em.persist(method)
    await em.flush()
    return { userId, tenantId, methodId: method.id }
  }
  const verify = (service: MfaVerificationService, challengeId: string, userId: string, code: string) =>
    service.verifyChallenge(challengeId, 'totp', { code }, undefined, { userId })
  const currentCode = () => new TOTP({ secret: Secret.fromBase32(SECRET), period: 30, digits: 6 }).generate()
  const invalidCode = () => {
    const totp = new TOTP({ secret: Secret.fromBase32(SECRET), period: 30, digits: 6 })
    return ['000000', '000001', '000002', '000003'].find((code) => totp.validate({ token: code, window: 1 }) === null) ?? '999999'
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'mfa_9153', POSTGRES_USER: 'mfa_test', POSTGRES_PASSWORD: 'mfa_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'mfa_9153', user: 'mfa_test', password: 'mfa_test',
      entities: [MfaChallenge, MfaEnforcementPolicy, MfaRecoveryCode, MfaVerificationState, UserMfaMethod],
      pool: { min: 0, max: 6 },
      onQuery: (sql) => {
        statements.push(sql)
        return sql
      },
    })
    await orm.schema.create()
  }, 120_000)

  afterEach(async () => {
    jest.clearAllMocks()
    await manager().execute('truncate mfa_challenges, mfa_enforcement_policies, mfa_recovery_codes, mfa_verification_states, user_mfa_methods')
  })

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  test('migration up enforces tenant/user uniqueness and down preserves existing MFA data', async () => {
    if (!orm) throw new Error('[internal] Test database not initialized')
    const database = orm
    const em = manager()
    const { userId, tenantId, methodId } = await fixture()
    const runner = new MigrationRunner(em.getDriver(), { transactional: true }, database.config)
    const run = (direction: 'up' | 'down') => runner.run(
      new Migration20261115235522_security(em.getDriver(), database.config), direction,
    )
    const tableExists = async () => {
      const [result] = await em.execute<Array<{ table_name: string | null }>>(
        "select to_regclass('public.mfa_verification_states') as table_name",
      )
      return result.table_name !== null
    }
    await run('down')
    expect(await tableExists()).toBe(false)
    try {
      await run('up')
      const insert = (targetTenantId: string) => em.execute(
        'insert into mfa_verification_states (user_id, tenant_id, reset_at, updated_at) values (?, ?, now(), now())',
        [userId, targetTenantId],
      )
      await insert(tenantId)
      const [inserted] = await em.execute<Array<{ attempts: number }>>(
        'select attempts from mfa_verification_states where user_id = ? and tenant_id = ?',
        [userId, tenantId],
      )
      expect(inserted.attempts).toBe(0)
      await expect(insert(tenantId)).rejects.toMatchObject({ code: '23505' })
      await insert(randomUUID())
      const [counted] = await em.execute<Array<{ total: string }>>(
        'select count(*) as total from mfa_verification_states where user_id = ?',
        [userId],
      )
      expect(Number(counted.total)).toBe(2)
      await run('down')
      expect(await tableExists()).toBe(false)
      expect(await manager().count(UserMfaMethod, { id: methodId })).toBe(1)
    } finally {
      if (!await tableExists()) await run('up')
      await database.schema.update()
    }
  })

  test('portal MFA migration upgrades existing backoffice rows and purges portal rows on rollback', async () => {
    if (!orm) throw new Error('[internal] Test database not initialized')
    const database = orm
    const em = manager()
    const { userId, tenantId } = await fixture()
    await createService().createChallenge(userId)
    await em.execute(
      'insert into mfa_verification_states (user_id, tenant_id, reset_at, updated_at) values (?, ?, now(), now())',
      [userId, tenantId],
    )
    await em.execute(
      'insert into mfa_recovery_codes (user_id, tenant_id, code_hash, created_at) values (?, ?, ?, now())',
      [userId, tenantId, 'backoffice-code-hash'],
    )
    await em.execute(`insert into mfa_enforcement_policies (scope, tenant_id, enforced_by, created_at, updated_at)
      values ('tenant', ?, ?, now(), now())`, [tenantId, userId])
    const runner = new MigrationRunner(em.getDriver(), { transactional: true }, orm.config)
    const run = (direction: 'up' | 'down') => runner.run(
      new Migration20261202120000_portal_mfa_principal(em.getDriver(), database.config), direction,
    )
    const readBackofficeRows = async () => ({
      methods: await em.execute('select id, user_id, type, secret from user_mfa_methods order by id'),
      challenges: await em.execute('select id, user_id, expires_at from mfa_challenges order by id'),
      states: await em.execute('select id, user_id, attempts from mfa_verification_states order by id'),
      recovery: await em.execute('select id, user_id, code_hash from mfa_recovery_codes order by id'),
      policies: await em.execute('select id, tenant_id, scope from mfa_enforcement_policies order by id'),
    })

    await run('down')
    let upgraded = false
    try {
      const expected = await readBackofficeRows()
      await run('up')
      upgraded = true
      expect(await readBackofficeRows()).toEqual(expected)
      for (const table of ['user_mfa_methods', 'mfa_challenges', 'mfa_verification_states', 'mfa_recovery_codes']) {
        expect(await em.execute(`select principal_type from ${table}`)).toEqual([{ principal_type: 'user' }])
      }

      expect(await em.execute('select audience from mfa_enforcement_policies')).toEqual([{ audience: 'backoffice' }])

      await em.execute(`insert into mfa_recovery_codes
        (user_id, tenant_id, code_hash, principal_type, created_at)
        values (?, ?, 'portal-code-hash', 'customer_user', now())`, [userId, tenantId])
      await em.execute(`insert into mfa_enforcement_policies
        (scope, tenant_id, enforced_by, audience, created_at, updated_at)
        values ('tenant', ?, ?, 'portal', now(), now())`, [tenantId, userId])
      await em.execute(`insert into user_mfa_methods
        (user_id, tenant_id, type, principal_type, created_at, updated_at)
        values (?, ?, 'totp', 'customer_user', now(), now())`, [userId, tenantId])
      await em.execute(`insert into mfa_challenges
        (user_id, tenant_id, principal_type, expires_at, created_at)
        values (?, ?, 'customer_user', now(), now())`, [userId, tenantId])
      await em.execute(`insert into mfa_verification_states
        (user_id, tenant_id, principal_type, reset_at, updated_at)
        values (?, ?, 'customer_user', now(), now())`, [userId, tenantId])
      await run('down')
      upgraded = false
      expect(await readBackofficeRows()).toEqual(expected)
    } finally {
      if (!upgraded) await run('up')
    }
  })

  test('concurrent portal removals leave one allowed factor under enforcement', async () => {
    const em = manager()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const principal = { type: PrincipalType.CUSTOMER_USER, id: randomUUID() } as const
    const methods = ['totp', 'passkey'].map((type) => em.create(UserMfaMethod, {
      userId: principal.id, principalType: principal.type, tenantId, organizationId, type,
    }))
    em.persist(methods)
    em.persist(em.create(MfaEnforcementPolicy, {
      tenantId, organizationId, scope: EnforcementScope.ORGANISATION,
      audience: EnforcementAudience.PORTAL, isEnforced: true,
      allowedMethods: ['totp', 'passkey'], enforcedBy: randomUUID(),
    }))
    await em.flush()

    const registry = new MfaProviderRegistry()
    statements.length = 0
    const results = await Promise.allSettled(methods.map((method) =>
      new MfaService(manager(), registry).removeMethod(principal, method.id),
    ))
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = results.find((result) => result.status === 'rejected')
    expect(refused?.reason).toMatchObject({ statusCode: 409 })
    expect(statements.filter((sql) => sql.includes('pg_advisory_xact_lock'))).toHaveLength(2)
    expect(statements.filter((sql) => sql.includes('from "mfa_enforcement_policies"'))).toHaveLength(6)
    expect(statements.filter((sql) => sql.includes('from "user_mfa_methods"'))).toHaveLength(4)
    expect(statements.filter((sql) => sql.startsWith('update "user_mfa_methods"'))).toHaveLength(1)
    const remaining = await manager().find(UserMfaMethod, { userId: principal.id, isActive: true })
    expect(remaining).toHaveLength(1)
    await expect(new MfaService(manager(), registry).removeMethod(principal, remaining[0].id))
      .rejects.toMatchObject({ statusCode: 409 })
  })

  test('portal removal uses the configured enforcement override inside the transaction', async () => {
    const em = manager()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const principal = { type: PrincipalType.CUSTOMER_USER, id: randomUUID() } as const
    const method = em.create(UserMfaMethod, {
      userId: principal.id, principalType: principal.type, tenantId, organizationId, type: 'totp',
    })
    em.persist(method)
    await em.flush()

    const effectivePolicy = new MfaEnforcementPolicy()
    effectivePolicy.isEnforced = true
    effectivePolicy.allowedMethods = ['totp']
    const resolveEffectivePolicy = jest.fn(async (
      _tenantId: string,
      _organizationId: string | null | undefined,
      _audience: EnforcementAudience,
      transaction?: EntityManager,
    ) => {
      expect(transaction?.isInTransaction()).toBe(true)
      return effectivePolicy
    })
    const service = new MfaService(em, new MfaProviderRegistry(), config, null, { resolveEffectivePolicy })

    await expect(service.removeMethod(principal, method.id)).rejects.toMatchObject({ statusCode: 409 })
    expect(resolveEffectivePolicy).toHaveBeenCalledWith(
      tenantId, organizationId, EnforcementAudience.PORTAL, expect.anything(),
    )
    expect(await manager().count(UserMfaMethod, { id: method.id, isActive: true })).toBe(1)
  })

  test('fresh challenges and service instances share the budget; lock expires without extending on blocked calls', async () => {
    const { userId, tenantId } = await fixture()
    for (let attempt = 0; attempt < config.mfa.maxAttempts; attempt += 1) {
      const service = createService()
      const { challengeId } = await service.createChallenge(userId)
      expect(await verify(service, challengeId, userId, invalidCode())).toBe(false)
    }
    const em = manager()
    const state = await em.findOneOrFail(MfaVerificationState, { userId, tenantId })
    expect(state.attempts).toBe(3)
    expect(state.lockedUntil?.getTime()).toBeGreaterThan(Date.now())
    const service = createService()
    const { challengeId } = await service.createChallenge(userId)
    expect(await verify(service, challengeId, userId, currentCode())).toBe(false)
    expect(await manager().findOneOrFail(MfaVerificationState, { userId, tenantId })).toMatchObject({ lockedUntil: state.lockedUntil })
    expect(emitSecurityEvent).toHaveBeenCalledTimes(1)
    state.lockedUntil = new Date(Date.now() - 1)
    state.resetAt = state.lockedUntil
    await em.flush()
    expect(await verify(createService(), challengeId, userId, currentCode())).toBe(true)
    expect((await manager().findOneOrFail(MfaVerificationState, { userId, tenantId })).attempts).toBe(0)
  })

  test('a consumed TOTP code is rejected on another challenge and another provider instance', async () => {
    const { userId, methodId } = await fixture()
    const code = currentCode()
    const first = createService()
    const second = createService()
    const challengeA = await first.createChallenge(userId)
    const challengeB = await second.createChallenge(userId)
    expect(await verify(first, challengeA.challengeId, userId, code)).toBe(true)
    expect(await verify(second, challengeB.challengeId, userId, code)).toBe(false)
    await expect(verify(createService(), challengeA.challengeId, userId, code)).rejects.toMatchObject({ statusCode: 400 })
    const method = await manager().findOneOrFail(UserMfaMethod, { id: methodId })
    expect(method.providerMetadata?.lastAcceptedTimeStep).toEqual(expect.any(Number))
  })

  test('concurrent valid submissions evaluate one proof and cannot starve an unrelated account', async () => {
    const owner = await fixture()
    const unrelated = await fixture()
    let entered: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const provider = new TotpProvider(config, 'test-setup-secret')
    const originalVerify = provider.verify.bind(provider)
    const verifySpy = jest.spyOn(provider, 'verify').mockImplementation(async (...args) => {
      entered()
      await gate
      return originalVerify(...args)
    })
    const holder = createService(manager(), provider)
    const challengeA = await holder.createChallenge(owner.userId)
    const challengeB = await createService().createChallenge(owner.userId)
    const challengeOther = await createService().createChallenge(unrelated.userId)
    const code = currentCode()
    const first = verify(holder, challengeA.challengeId, owner.userId, code)
    try {
      await reached
      const contenders = await Promise.all(Array.from({ length: 8 }, () =>
        verify(createService(), challengeB.challengeId, owner.userId, code)))
      expect(contenders).toEqual(Array(8).fill(false))
      expect(await verify(createService(), challengeOther.challengeId, unrelated.userId, currentCode())).toBe(true)
      expect(verifySpy).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await first
    }
    expect(await verify(createService(), challengeB.challengeId, owner.userId, code)).toBe(false)
  })

  test('parallel failures cannot exceed the account budget even with fresh challenges', async () => {
    const { userId, tenantId } = await fixture()
    const challenges = await Promise.all(Array.from({ length: 9 }, () => createService().createChallenge(userId)))
    await Promise.all(challenges.map(({ challengeId }) => verify(createService(), challengeId, userId, invalidCode())))
    for (const { challengeId } of challenges) {
      await verify(createService(), challengeId, userId, invalidCode())
    }
    expect((await manager().findOneOrFail(MfaVerificationState, { userId, tenantId })).attempts).toBe(config.mfa.maxAttempts)
    expect(emitSecurityEvent).toHaveBeenCalledTimes(1)
  })

  test('wrong-owner challenges cannot spend another account budget and another tenant remains independent', async () => {
    const owner = await fixture()
    const other = await fixture()
    const challenge = await createService().createChallenge(owner.userId)
    await expect(verify(createService(), challenge.challengeId, other.userId, invalidCode())).rejects.toMatchObject({ statusCode: 404 })
    expect(await manager().count(MfaVerificationState, {})).toBe(0)
    for (let attempt = 0; attempt < config.mfa.maxAttempts; attempt += 1) {
      const { challengeId } = await createService().createChallenge(owner.userId)
      await verify(createService(), challengeId, owner.userId, invalidCode())
    }
    const { challengeId } = await createService().createChallenge(other.userId)
    expect(await verify(createService(), challengeId, other.userId, currentCode())).toBe(true)
  })

  test('a failed transaction does not consume a TOTP step or accept the challenge', async () => {
    const { userId, methodId } = await fixture()
    const em = manager()
    const provider = new TotpProvider(config, 'test-setup-secret')
    const verifySpy = jest.spyOn(provider, 'verify')
    const service = createService(em, provider)
    const { challengeId } = await service.createChallenge(userId)
    let failNextFlush = true
    em.getEventManager().registerSubscriber({
      beforeFlush: () => {
        if (!failNextFlush) return
        failNextFlush = false
        throw new Error('[internal] Simulated persistence failure')
      },
    })
    await expect(verify(service, challengeId, userId, currentCode())).rejects.toThrow('Simulated persistence failure')
    expect(verifySpy).toHaveBeenCalledTimes(1)
    expect((await manager().findOneOrFail(UserMfaMethod, { id: methodId })).providerMetadata).toEqual({})
    expect((await manager().findOneOrFail(MfaChallenge, { id: challengeId })).verifiedAt).toBeNull()
    expect(emitSecurityEvent).not.toHaveBeenCalled()
    expect(await verify(createService(), challengeId, userId, currentCode())).toBe(true)
  })

  test('staff recovery challenge ends on maxAttempts, locks verification state, and preserves valid recovery codes on PostgreSQL', async () => {
    const { userId, tenantId } = await fixture()
    const validCode = 'ABCDE12345'
    const secondValidCode = 'FEDCBA9876'
    const em = manager()
    const now = new Date()
    em.persist([
      em.create(MfaRecoveryCode, { userId, tenantId, codeHash: await hash(validCode, 4), isUsed: false, createdAt: now }),
      em.create(MfaRecoveryCode, { userId, tenantId, codeHash: await hash(secondValidCode, 4), isUsed: false, createdAt: now }),
    ])
    await em.flush()

    const createStaffRecoveryService = (serviceEm: EntityManager = manager()) => {
      const registry = new MfaProviderRegistry()
      registry.register(new TotpProvider(config, 'test-setup-secret'))
      const mfaService = new MfaService(serviceEm, registry, config)
      return new MfaVerificationService(
        serviceEm,
        registry,
        mfaService,
        { getEffectivePolicyForUser: async () => null } as unknown as MfaEnforcementService,
        config,
      )
    }

    // Control: malformed + valid wrong attempt followed by a valid lowercase/hyphenated code succeeds once and blocks replay
    const controlChallenge = await createStaffRecoveryService().createChallenge(userId)
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, 'ab cd', {
      challengeId: controlChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'invalid', attemptsRemaining: 2 })
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, '0123456789', {
      challengeId: controlChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'invalid', attemptsRemaining: 1 })
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, ' abcde-12345 ', {
      challengeId: controlChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'verified' })
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, secondValidCode, {
      challengeId: controlChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'gone' })
    expect(await manager().count(MfaRecoveryCode, { userId, isUsed: true })).toBe(1)

    // Exhaustion: maxAttempts (3) wrong codes end the challenge and lock the account without burning remaining valid codes
    const lockoutChallenge = await createStaffRecoveryService().createChallenge(userId)
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, 'ab cd', {
      challengeId: lockoutChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'invalid', attemptsRemaining: 2 })
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, '0123456789', {
      challengeId: lockoutChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'invalid', attemptsRemaining: 1 })
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, 'ab cd', {
      challengeId: lockoutChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'invalid', attemptsRemaining: 0 })

    const expiredChallenge = await manager().findOneOrFail(MfaChallenge, { id: lockoutChallenge.challengeId })
    expect(expiredChallenge.attempts).toBe(3)
    expect(expiredChallenge.expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
    const lockedState = await manager().findOneOrFail(MfaVerificationState, { userId, tenantId })
    expect(lockedState.attempts).toBe(3)
    expect(lockedState.lockedUntil?.getTime()).toBeGreaterThan(Date.now())

    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, secondValidCode, {
      challengeId: lockoutChallenge.challengeId,
      tenantId,
    })).toEqual({ status: 'gone' })

    const freshWhileLocked = await createStaffRecoveryService().createChallenge(userId)
    expect(await createStaffRecoveryService().verifyStaffRecoveryChallenge(userId, secondValidCode, {
      challengeId: freshWhileLocked.challengeId,
      tenantId,
    })).toEqual({ status: 'locked' })
    expect(await manager().count(MfaRecoveryCode, { userId, isUsed: true })).toBe(1)
  })

  test('concurrent staff recovery submissions serialize on the per-account advisory lock and roll back cleanly on persistence failure', async () => {
    const { userId, tenantId } = await fixture()
    const validCode = 'ABCDE12345'
    const secondValidCode = 'FEDCBA9876'
    const em = manager()
    const now = new Date()
    em.persist([
      em.create(MfaRecoveryCode, { userId, tenantId, codeHash: await hash(validCode, 4), isUsed: false, createdAt: now }),
      em.create(MfaRecoveryCode, { userId, tenantId, codeHash: await hash(secondValidCode, 4), isUsed: false, createdAt: now }),
    ])
    await em.flush()

    const createStaffRecoveryService = (serviceEm: EntityManager = manager(), mfaOverride?: MfaService) => {
      const registry = new MfaProviderRegistry()
      registry.register(new TotpProvider(config, 'test-setup-secret'))
      const mfaService = mfaOverride ?? new MfaService(serviceEm, registry, config)
      return {
        mfaService,
        service: new MfaVerificationService(
          serviceEm,
          registry,
          mfaService,
          { getEffectivePolicyForUser: async () => null } as unknown as MfaEnforcementService,
          config,
        ),
      }
    }

    // 1. Rolled-back transaction after claiming a recovery code leaves zero partial consumption.
    const rollbackChallenge = await createStaffRecoveryService().service.createChallenge(userId)
    const failingEm = manager()
    let failFlush = true
    failingEm.getEventManager().registerSubscriber({
      beforeFlush: () => {
        if (!failFlush) return
        failFlush = false
        throw new Error('[internal] Simulated staff recovery flush failure')
      },
    })
    try {
      await expect(
        createStaffRecoveryService(failingEm).service.verifyStaffRecoveryChallenge(userId, validCode, {
          challengeId: rollbackChallenge.challengeId,
          tenantId,
        }),
      ).rejects.toThrow('Simulated staff recovery flush failure')
    } finally {
      failFlush = false
    }
    expect((await manager().findOneOrFail(MfaChallenge, { id: rollbackChallenge.challengeId })).verifiedAt).toBeNull()
    expect(await manager().count(MfaRecoveryCode, { userId, isUsed: true })).toBe(0)

    // 2. Two concurrent contenders on the same staff challenge: winner completes, contender gets locked without running claimRecoveryCode.
    let entered: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })

    const holderEm = manager()
    const holderMfaService = new MfaService(holderEm, new MfaProviderRegistry(), config)
    const originalClaim = holderMfaService.claimRecoveryCode.bind(holderMfaService)
    jest.spyOn(holderMfaService, 'claimRecoveryCode').mockImplementation(async (...args) => {
      const claimed = await originalClaim(...args)
      entered()
      await gate
      return claimed
    })
    const contenderEm = manager()
    const contenderMfaService = new MfaService(contenderEm, new MfaProviderRegistry(), config)
    const contenderClaimSpy = jest.spyOn(contenderMfaService, 'claimRecoveryCode')

    const { service: holderService } = createStaffRecoveryService(holderEm, holderMfaService)
    const { service: contenderService } = createStaffRecoveryService(contenderEm, contenderMfaService)

    const winnerPromise = holderService.verifyStaffRecoveryChallenge(userId, validCode, {
      challengeId: rollbackChallenge.challengeId,
      tenantId,
    })
    let contenderResult: Awaited<ReturnType<MfaVerificationService['verifyStaffRecoveryChallenge']>>
    try {
      await reached
      contenderResult = await contenderService.verifyStaffRecoveryChallenge(userId, secondValidCode, {
        challengeId: rollbackChallenge.challengeId,
        tenantId,
      })
    } finally {
      release()
    }
    const winnerResult = await winnerPromise

    expect(winnerResult).toEqual({ status: 'verified' })
    expect(contenderResult).toEqual({ status: 'locked' })
    expect(contenderClaimSpy).not.toHaveBeenCalled()
    expect((await manager().findOneOrFail(MfaChallenge, { id: rollbackChallenge.challengeId })).verifiedAt).toBeInstanceOf(Date)
    expect(await manager().count(MfaRecoveryCode, { userId, isUsed: true })).toBe(1)
  })

  describe('portal mixed factor vs recovery concurrency on PostgreSQL', () => {
    const createPortalFixture = async () => {
      const em = manager()
      const principal = { type: PrincipalType.CUSTOMER_USER, id: randomUUID() } as const
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const now = new Date()
      const method = em.create(UserMfaMethod, {
        userId: principal.id,
        principalType: principal.type,
        tenantId,
        organizationId,
        type: 'totp',
        secret: SECRET,
        providerMetadata: {},
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      const codeOne = 'ABCDE12345'
      const codeTwo = 'FEDCBA9876'
      const recoveryRows = await Promise.all(
        [codeOne, codeTwo].map(async (plaintext) =>
          em.create(MfaRecoveryCode, {
            userId: principal.id,
            principalType: principal.type,
            tenantId,
            codeHash: await hash(plaintext, 4),
            isUsed: false,
            createdAt: now,
          }),
        ),
      )
      em.persist([method, ...recoveryRows])
      await em.flush()
      return { principal, tenantId, organizationId, methodId: method.id, recoveryCodes: [codeOne, codeTwo] }
    }

    const createPortalVerificationService = (
      em: EntityManager = manager(),
      provider = new TotpProvider(config, 'test-setup-secret'),
      mfaServiceOverride?: MfaService,
    ) => {
      const registry = new MfaProviderRegistry()
      registry.register(provider)
      const mfaService = mfaServiceOverride ?? new MfaService(em, registry, config)
      return {
        mfaService,
        service: new MfaVerificationService(
          em,
          registry,
          mfaService,
          {
            getEffectivePolicyForUser: async () => null,
            resolveEffectivePolicy: async () => null,
          } as unknown as MfaEnforcementService,
          config,
        ),
      }
    }

    const waitForBlockedQuery = async () => {
      const observer = manager()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const [row] = await observer.execute<Array<{ blocked: boolean }>>(
          "select exists(select 1 from pg_stat_activity where wait_event_type = 'Lock' and coalesce(array_length(pg_blocking_pids(pid), 1), 0) > 0) as blocked",
        )
        if (row?.blocked) return true
        await delay(20)
      }
      return false
    }

    test('normal TOTP verification winning the race prevents concurrent recovery from completing or consuming a code', async () => {
      const { principal, tenantId, organizationId, recoveryCodes } = await createPortalFixture()
      const { service: setupService } = createPortalVerificationService()
      const { challengeId } = await setupService.createChallenge(principal, { tenantId, organizationId })

      let entered: () => void = () => undefined
      let release: () => void = () => undefined
      const reached = new Promise<void>((resolve) => { entered = resolve })
      const gate = new Promise<void>((resolve) => { release = resolve })

      const provider = new TotpProvider(config, 'test-setup-secret')
      const originalVerify = provider.verify.bind(provider)
      jest.spyOn(provider, 'verify').mockImplementation(async (...args) => {
        entered()
        await gate
        return originalVerify(...args)
      })

      const { service: totpService } = createPortalVerificationService(manager(), provider)
      const { service: recoveryService } = createPortalVerificationService(manager())

      const totpPromise = totpService.verifyChallenge(
        challengeId,
        'totp',
        { code: currentCode() },
        undefined,
        { userId: principal.id, principalType: PrincipalType.CUSTOMER_USER },
      )
      let recoveryPromise: Promise<{ status: string; attemptsRemaining?: number }> | undefined
      try {
        await reached
        recoveryPromise = recoveryService.verifyRecoveryCodeForChallenge(challengeId, principal, recoveryCodes[0])
        expect(await waitForBlockedQuery()).toBe(true)
      } finally {
        release()
      }

      const [totpVerified, recoveryResult] = await Promise.all([totpPromise, recoveryPromise!])
      expect(totpVerified).toBe(true)
      expect(recoveryResult).toEqual({ status: 'gone' })

      const persistedChallenge = await manager().findOneOrFail(MfaChallenge, { id: challengeId })
      expect(persistedChallenge.verifiedAt).toBeInstanceOf(Date)
      expect(persistedChallenge.methodType).toBe('totp')
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: true })).toBe(0)
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: false })).toBe(2)
      expect(emitSecurityEvent).toHaveBeenCalledWith('security.mfa.verified', expect.objectContaining({
        userId: principal.id,
        principalType: PrincipalType.CUSTOMER_USER,
        challengeId,
        methodType: 'totp',
      }))
      expect(emitSecurityEvent).not.toHaveBeenCalledWith('security.mfa.recovery_used', expect.anything())
    })

    test('recovery winning the race prevents concurrent TOTP verification from completing or consuming a TOTP step', async () => {
      const { principal, tenantId, organizationId, methodId, recoveryCodes } = await createPortalFixture()
      const { service: setupService } = createPortalVerificationService()
      const { challengeId } = await setupService.createChallenge(principal, { tenantId, organizationId })

      let entered: () => void = () => undefined
      let release: () => void = () => undefined
      const reached = new Promise<void>((resolve) => { entered = resolve })
      const gate = new Promise<void>((resolve) => { release = resolve })

      const recoveryEm = manager()
      const recoveryRegistry = new MfaProviderRegistry()
      const recoveryMfaService = new MfaService(recoveryEm, recoveryRegistry, config)
      const originalClaim = recoveryMfaService.claimRecoveryCode.bind(recoveryMfaService)
      jest.spyOn(recoveryMfaService, 'claimRecoveryCode').mockImplementation(async (...args) => {
        const claimed = await originalClaim(...args)
        entered()
        await gate
        return claimed
      })

      const { service: recoveryService } = createPortalVerificationService(recoveryEm, undefined, recoveryMfaService)
      const { service: totpService } = createPortalVerificationService(manager())

      const recoveryPromise = recoveryService.verifyRecoveryCodeForChallenge(challengeId, principal, recoveryCodes[0])
      let totpPromise: Promise<boolean> | undefined
      try {
        await reached
        totpPromise = totpService.verifyChallenge(
          challengeId,
          'totp',
          { code: currentCode() },
          undefined,
          { userId: principal.id, principalType: PrincipalType.CUSTOMER_USER },
        )
        expect(await waitForBlockedQuery()).toBe(true)
      } finally {
        release()
      }

      const [recoveryResult, totpOutcome] = await Promise.allSettled([recoveryPromise, totpPromise!])
      expect(recoveryResult).toEqual({ status: 'fulfilled', value: { status: 'verified' } })
      expect(totpOutcome.status).toBe('rejected')
      if (totpOutcome.status === 'rejected') {
        expect(totpOutcome.reason).toMatchObject({ statusCode: 400 })
      }

      const persistedChallenge = await manager().findOneOrFail(MfaChallenge, { id: challengeId })
      expect(persistedChallenge.verifiedAt).toBeInstanceOf(Date)
      expect(persistedChallenge.methodType).toBe('recovery_code')
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: true })).toBe(1)
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: false })).toBe(1)
      expect((await manager().findOneOrFail(UserMfaMethod, { id: methodId })).providerMetadata).toEqual({})
    })

    test('rolled-back recovery and factor transactions leave zero partial consumption on a portal challenge', async () => {
      const { principal, tenantId, organizationId, methodId, recoveryCodes } = await createPortalFixture()
      const { service: setupService } = createPortalVerificationService()
      const { challengeId } = await setupService.createChallenge(principal, { tenantId, organizationId })

      // 1. Force a failure inside recovery transaction AFTER claimRecoveryCode updates mfa_recovery_codes.
      const failingRecoveryEm = manager()
      const originalTransactional = failingRecoveryEm.transactional.bind(failingRecoveryEm)
      jest.spyOn(failingRecoveryEm, 'transactional').mockImplementation((async (cb: (txEm: EntityManager) => Promise<unknown>) => {
        return originalTransactional(async (txEm) => {
          const originalExecute = txEm.execute.bind(txEm)
          jest.spyOn(txEm, 'execute').mockImplementation((async (query: string, params?: unknown[]) => {
            if (typeof query === 'string' && query.includes('UPDATE mfa_challenges SET verified_at')) {
              throw new Error('[internal] Simulated recovery challenge update failure')
            }
            return originalExecute(query as never, params as never)
          }) as typeof txEm.execute)
          return cb(txEm)
        })
      }) as typeof failingRecoveryEm.transactional)

      const { service: failingRecoveryService } = createPortalVerificationService(failingRecoveryEm)
      await expect(
        failingRecoveryService.verifyRecoveryCodeForChallenge(challengeId, principal, recoveryCodes[0]),
      ).rejects.toThrow('Simulated recovery challenge update failure')

      expect((await manager().findOneOrFail(MfaChallenge, { id: challengeId })).verifiedAt).toBeNull()
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: true })).toBe(0)
      expect(emitSecurityEvent).not.toHaveBeenCalled()

      // 2. Force a flush failure inside TOTP verification on the same portal challenge.
      const failingTotpEm = manager()
      let failFlush = true
      failingTotpEm.getEventManager().registerSubscriber({
        beforeFlush: () => {
          if (!failFlush) return
          failFlush = false
          throw new Error('[internal] Simulated portal TOTP flush failure')
        },
      })
      const { service: failingTotpService } = createPortalVerificationService(failingTotpEm)
      await expect(
        failingTotpService.verifyChallenge(
          challengeId,
          'totp',
          { code: currentCode() },
          undefined,
          { userId: principal.id, principalType: PrincipalType.CUSTOMER_USER },
        ),
      ).rejects.toThrow('Simulated portal TOTP flush failure')

      expect((await manager().findOneOrFail(MfaChallenge, { id: challengeId })).verifiedAt).toBeNull()
      expect((await manager().findOneOrFail(UserMfaMethod, { id: methodId })).providerMetadata).toEqual({})
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: true })).toBe(0)

      // 3. The unconsumed recovery code still completes the challenge cleanly afterward.
      const { service: freshRecoveryService } = createPortalVerificationService(manager())
      expect(await freshRecoveryService.verifyRecoveryCodeForChallenge(challengeId, principal, recoveryCodes[0]))
        .toEqual({ status: 'verified' })
      expect(await manager().count(MfaRecoveryCode, { userId: principal.id, isUsed: true })).toBe(1)
    })

    test('expiring pending enrolment challenges invalidates sibling setup challenges and stale pending setups, serializes confirmMethod under the confirmation lock, and rolls back cleanly on failure', async () => {
      const principal = { type: PrincipalType.CUSTOMER_USER, id: randomUUID() } as const
      const otherPrincipal = { type: PrincipalType.CUSTOMER_USER, id: randomUUID() } as const
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const resolver = {
        resolve: async (id: string) => ({ id, email: `${id}@portal.test`, tenantId, organizationId }),
      }

      const createContextEm = () => {
        if (!orm) throw new Error('[internal] Test database not initialized')
        return orm.em.fork({ useContext: true })
      }

      const createPortalServicesWithResolver = (em: EntityManager = createContextEm()) => {
        const provider = new TotpProvider(config, 'test-setup-secret')
        const registry = new MfaProviderRegistry()
        registry.register(provider)
        const mfaService = new MfaService(em, registry, config, resolver)
        const service = new MfaVerificationService(
          em,
          registry,
          mfaService,
          {
            getEffectivePolicyForUser: async () => null,
            resolveEffectivePolicy: async () => null,
          } as unknown as MfaEnforcementService,
          config,
        )
        return { mfaService, service }
      }

      const setupPair = createPortalServicesWithResolver()
      const first = await setupPair.service.createChallenge(principal, {
        step: MfaChallengeStep.ENROLL,
        tenantId,
        organizationId,
      })
      const second = await setupPair.service.createChallenge(principal, {
        step: MfaChallengeStep.ENROLL,
        tenantId,
        organizationId,
      })
      const unrelated = await setupPair.service.createChallenge(otherPrincipal, {
        step: MfaChallengeStep.ENROLL,
        tenantId,
        organizationId,
      })

      const ownerSetup = await setupPair.mfaService.setupMethod(principal, 'totp', { label: 'Owner TOTP' })
      const attackerSetup = await setupPair.mfaService.setupMethod(principal, 'totp', { label: 'Attacker TOTP' })
      const legacyNullHashSetup = manager().create(UserMfaMethod, {
        userId: principal.id,
        principalType: principal.type,
        tenantId,
        organizationId,
        type: 'totp',
        isActive: false,
        secret: 'legacy-null-hash-setup',
        secretHash: null,
        providerMetadata: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      const legacyEm = manager()
      legacyEm.persist(legacyNullHashSetup)
      await legacyEm.flush()

      const ownerSecret = String(ownerSetup.clientData.secret)
      const ownerCode = new TOTP({ secret: Secret.fromBase32(ownerSecret), period: 30, digits: 6 }).generate()
      const wrongCode = ['000000', '000001', '000002', '000003'].find((code) => code !== ownerCode) ?? '999999'

      // 1. Failed confirmation inside the lock rolls back verified_at and leaves sibling challenges/setups untouched.
      const failingAttempt = createPortalServicesWithResolver()
      await expect(
        failingAttempt.service.runWithEnrollmentConfirmationLock(principal, tenantId, async () => {
          const claimed = await failingAttempt.service.markChallengeVerified(first.challengeId, principal, 'totp')
          expect(claimed).toBe(true)
          await failingAttempt.mfaService.confirmMethod(principal, ownerSetup.setupId, { code: wrongCode }, 'totp')
        }),
      ).rejects.toThrow('Invalid TOTP code')

      expect((await manager().findOneOrFail(MfaChallenge, { id: first.challengeId })).verifiedAt).toBeNull()
      expect((await manager().findOneOrFail(MfaChallenge, { id: second.challengeId })).expiresAt.getTime()).toBeGreaterThan(Date.now())
      expect((await manager().findOneOrFail(UserMfaMethod, { id: legacyNullHashSetup.id })).deletedAt).toBeNull()

      // 2. Successful confirmation nests confirmMethod as a savepoint on the lock connection, blocks concurrent try/wait contenders, and invalidates sibling challenges + pending setups (including secret_hash IS NULL).
      let entered: () => void = () => undefined
      let release: () => void = () => undefined
      const reached = new Promise<void>((resolve) => { entered = resolve })
      const gate = new Promise<void>((resolve) => { release = resolve })

      const holder = createPortalServicesWithResolver()
      const contender = createPortalServicesWithResolver()
      const waiter = createPortalServicesWithResolver()

      statements.length = 0
      const firstRun = holder.service.runWithEnrollmentConfirmationLock(principal, tenantId, async () => {
        entered()
        await gate
        const claimed = await holder.service.markChallengeVerified(first.challengeId, principal, 'totp')
        await holder.mfaService.confirmMethod(principal, ownerSetup.setupId, { code: ownerCode }, 'totp')
        const expired = await holder.service.expirePendingEnrollmentChallenges(principal, {
          tenantId,
          excludeChallengeId: first.challengeId,
          invalidatePendingSetups: true,
        })
        return { claimed, expired }
      })

      let waiterRun: Promise<{ acquired: true; value: number } | { acquired: false }>
      try {
        await reached
        const tryContender = await contender.service.runWithEnrollmentConfirmationLock(principal, tenantId, async () => 'should-not-run')
        expect(tryContender).toEqual({ acquired: false })
        waiterRun = waiter.service.runWithEnrollmentConfirmationLock(
          principal,
          tenantId,
          async () => (await waiter.mfaService.getUserMethods(principal)).length,
          { mode: 'wait' },
        )
        expect(await waitForBlockedQuery()).toBe(true)
      } finally {
        release()
      }

      expect(await firstRun).toEqual({ acquired: true, value: { claimed: true, expired: 1 } })
      expect(await waiterRun!).toEqual({ acquired: true, value: 1 })
      await expect(contender.service.markChallengeVerified(second.challengeId, principal, 'passkey')).resolves.toBe(false)
      await expect(contender.service.markChallengeVerified(unrelated.challengeId, otherPrincipal, 'totp')).resolves.toBe(true)
      expect((await manager().findOneOrFail(UserMfaMethod, { id: legacyNullHashSetup.id })).deletedAt).toBeInstanceOf(Date)

      // 3. Passing excludeSetupId explicitly preserves only the excluded setup and still invalidates secret_hash IS NULL rows.
      const keepSetup = await setupPair.mfaService.setupMethod(otherPrincipal, 'totp', { label: 'Keep TOTP' })
      const dropLegacyRow = manager().create(UserMfaMethod, {
        userId: otherPrincipal.id,
        principalType: otherPrincipal.type,
        tenantId,
        organizationId,
        type: 'totp',
        isActive: false,
        secret: 'drop-legacy-null-hash',
        secretHash: null,
        providerMetadata: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      const dropEm = manager()
      dropEm.persist(dropLegacyRow)
      await dropEm.flush()

      await setupPair.service.expirePendingEnrollmentChallenges(otherPrincipal, {
        tenantId,
        invalidatePendingSetups: true,
        excludeSetupId: keepSetup.setupId,
      })
      expect((await manager().findOneOrFail(UserMfaMethod, { id: dropLegacyRow.id })).deletedAt).toBeInstanceOf(Date)
      const keepCode = new TOTP({ secret: Secret.fromBase32(String(keepSetup.clientData.secret)), period: 30, digits: 6 }).generate()
      await expect(setupPair.mfaService.confirmMethod(otherPrincipal, keepSetup.setupId, { code: keepCode }, 'totp')).resolves.toEqual({})

      const attackerSecret = String(attackerSetup.clientData.secret)
      const attackerCode = new TOTP({ secret: Secret.fromBase32(attackerSecret), period: 30, digits: 6 }).generate()
      await expect(
        contender.mfaService.confirmMethod(principal, attackerSetup.setupId, { code: attackerCode }, 'totp'),
      ).rejects.toMatchObject({ statusCode: 404 })
    })
  })
})
