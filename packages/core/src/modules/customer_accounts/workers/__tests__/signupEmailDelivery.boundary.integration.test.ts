/** @jest-environment node */

/**
 * Boundary integration coverage for portal self-signup timing parity (#14973).
 *
 * Runs the real `POST /api/customer_accounts/signup` route handler, a real
 * `@open-mercato/queue` local queue, the real `signupEmailDelivery` worker,
 * the real `CustomerTokenService`, and a real `@open-mercato/events` bus
 * together against a transport (`sendEmail`) and persistent subscriber that
 * are deliberately held open or delayed.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { createQueue, type Queue } from '@open-mercato/queue'
import { createEventBus } from '@open-mercato/events'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  CustomerUser,
  CustomerUserEmailVerification,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import type { CustomerSignupEmailJobPayload } from '@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const knownUserId = '33333333-3333-4333-8333-333333333333'
const knownEmail = 'existing-buyer@example.test'
const freshEmail = 'fresh-buyer@example.test'
const raceEmail = 'race-buyer@example.test'

type StoredUser = {
  id: string
  tenantId: string
  organizationId: string
  email: string
  displayName: string
  isActive: boolean
  emailVerifiedAt: Date | null
  lastLoginAt: Date | null
  sessionsRevokedAt: Date | null
  deletedAt: Date | null
  passwordHash: string | null
  createdAt: Date
}

type StoredVerification = {
  id: string
  token: string
  purpose: string
  usedAt: Date | null
  expiresAt: Date
  userId: string
}

function createInMemorySignupStore() {
  const usersById = new Map<string, StoredUser>()
  const verifications = new Map<string, StoredVerification>()
  let userCounter = 0
  let tokenCounter = 0

  function reset() {
    usersById.clear()
    verifications.clear()
    userCounter = 0
    tokenCounter = 0
    usersById.set(knownUserId, {
      id: knownUserId,
      tenantId,
      organizationId,
      email: knownEmail,
      displayName: 'Existing Buyer',
      isActive: true,
      emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      lastLoginAt: null,
      sessionsRevokedAt: null,
      deletedAt: null,
      passwordHash: 'hashed',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })
  }

  function findActiveUserByEmail(email: string, targetTenantId: string): StoredUser | null {
    const normalized = email.toLowerCase()
    for (const user of usersById.values()) {
      if (user.tenantId === targetTenantId && user.deletedAt === null && user.email.toLowerCase() === normalized) {
        return user
      }
    }
    return null
  }

  const em = {
    getConnection() {
      return {
        execute: async () => [{ id: organizationId, slug: 'acme' }],
      }
    },
    create(entityCtor: unknown, data: Record<string, unknown>) {
      if (entityCtor === CustomerUserEmailVerification) {
        tokenCounter += 1
        const record: StoredVerification = {
          id: `ver-${tokenCounter}`,
          token: data.token as string,
          purpose: (data.purpose as string) ?? 'email_verification',
          usedAt: null,
          expiresAt: data.expiresAt as Date,
          userId: data.user as string,
        }
        verifications.set(record.id, record)
        return record
      }
      return data
    },
    persist(entity: unknown) {
      return {
        flush: async () => {
          const candidate = entity as Partial<StoredUser>
          if (candidate && typeof candidate.id === 'string' && typeof candidate.email === 'string') {
            const duplicate = findActiveUserByEmail(candidate.email, candidate.tenantId ?? tenantId)
            if (duplicate && duplicate.id !== candidate.id) {
              throw new UniqueConstraintViolationException(new Error('duplicate key value violates unique constraint'))
            }
            usersById.set(candidate.id, candidate as StoredUser)
          }
        },
      }
    },
    async transactional<Result>(work: (tx: typeof em) => Promise<Result>): Promise<Result> {
      return work(em)
    },
    async findOne(entityCtor: unknown, where: Record<string, unknown>) {
      if (entityCtor === CustomerUser) {
        const user = usersById.get(String(where.id ?? ''))
        if (!user) return null
        if (where.tenantId && user.tenantId !== where.tenantId) return null
        if (where.organizationId && user.organizationId !== where.organizationId) return null
        if (where.deletedAt === null && user.deletedAt !== null) return null
        return user
      }
      if (entityCtor === CustomerUserEmailVerification) {
        for (const record of verifications.values()) {
          if (record.token !== where.token) continue
          if (where.purpose && record.purpose !== where.purpose) continue
          return { ...record, user: usersById.get(record.userId) }
        }
        return null
      }
      return null
    },
    async nativeUpdate() {
      return 0
    },
    async nativeDelete(
      entityCtor: unknown,
      where: { user?: string; purpose?: string; usedAt?: null; id?: { $ne?: string } },
    ) {
      if (entityCtor !== CustomerUserEmailVerification) return 0
      let deleted = 0
      for (const [id, record] of verifications) {
        if (where.user && record.userId !== where.user) continue
        if (where.purpose && record.purpose !== where.purpose) continue
        if (where.usedAt === null && record.usedAt !== null) continue
        if (where.id?.$ne && id === where.id.$ne) continue
        verifications.delete(id)
        deleted += 1
      }
      return deleted
    },
    getKysely() {
      return {
        selectFrom() {
          const scope = new Map<string, string>()
          const lockQuery = {
            select: () => lockQuery,
            where(column: string, operator: string, value: string) {
              if (operator === '=') scope.set(column, value)
              return lockQuery
            },
            forUpdate: () => lockQuery,
            async executeTakeFirst() {
              const user = usersById.get(scope.get('id') ?? '')
              if (!user || user.tenantId !== scope.get('tenant_id') || user.organizationId !== scope.get('organization_id')) return undefined
              return { id: user.id }
            },
          }
          return lockQuery
        },
        updateTable(tableName: string) {
          if (tableName !== 'customer_user_email_verifications') {
            throw new Error(`unsupported table ${tableName}`)
          }
          let setValues: { used_at?: Date } = {}
          const wheres: Array<[string, string, unknown]> = []
          const builder = {
            set(values: { used_at?: Date }) {
              setValues = values
              return builder
            },
            where(col: string, op: string, val: unknown) {
              wheres.push([col, op, val])
              return builder
            },
            async executeTakeFirst() {
              let numUpdatedRows = 0
              for (const record of verifications.values()) {
                let matches = true
                for (const [col, op, val] of wheres) {
                  if (col === 'id' && record.id !== val) matches = false
                  if (col === 'used_at' && op === 'is' && val === null && record.usedAt !== null) matches = false
                  if (col === 'expires_at' && op === '>' && !(record.expiresAt.getTime() > (val as Date).getTime())) matches = false
                }
                if (matches) {
                  record.usedAt = setValues.used_at ?? null
                  numUpdatedRows += 1
                }
              }
              return { numUpdatedRows: BigInt(numUpdatedRows) }
            },
          }
          return builder
        },
      }
    },
  }

  const customerUserService = {
    async findByEmail(email: string, targetTenantId: string) {
      return findActiveUserByEmail(email, targetTenantId)
    },
    async createUser(email: string, password: string | null, displayName: string, scope: { tenantId: string; organizationId: string }) {
      userCounter += 1
      const user: StoredUser = {
        id: `44444444-4444-4444-8444-${String(userCounter).padStart(12, '0')}`,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        email,
        displayName,
        isActive: true,
        emailVerifiedAt: null,
        lastLoginAt: null,
        sessionsRevokedAt: null,
        deletedAt: null,
        passwordHash: password,
        createdAt: new Date(),
      }
      return user
    },
  }

  reset()
  return { em, customerUserService, usersById, reset }
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const store = createInMemorySignupStore()
const tokenService = new CustomerTokenService(store.em as never)
const createVerificationSpy = jest.spyOn(tokenService, 'createEmailVerification')
const mockSendEmail = jest.fn()
const mockUrlForCustomerOrg = jest.fn(async (_orgId: string, suffix: string) => `https://portal.example.test${suffix}`)
const mockLoggerError = jest.fn()
const mockReportError = jest.fn()
let signupQueue: Queue<CustomerSignupEmailJobPayload>

const mockContainer = {
  dispose: async () => undefined,
  resolve: (token: string) => {
    if (token === 'em') return store.em
    if (token === 'customerUserService') return store.customerUserService
    if (token === 'customerTokenService') return tokenService
    return null
  },
}

jest.mock('@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue')
  return {
    ...actual,
    getCustomerSignupEmailQueue: async () => signupQueue,
    enqueueCustomerSignupEmail: async (payload: CustomerSignupEmailJobPayload) => signupQueue.enqueue(payload),
  }
})

jest.mock('@open-mercato/core/modules/customer_accounts/lib/rateLimiter', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null })),
  customerSignupRateLimitConfig: {},
  customerSignupIpRateLimitConfig: {},
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext', () => {
  class TenantResolutionError extends Error {
    status = 400
  }
  return {
    TenantResolutionError,
    resolveTenantContext: jest.fn(async () => ({ tenantId, organizationId })),
  }
})

jest.mock('@open-mercato/core/modules/customer_accounts/lib/portalAccess', () => ({
  requireCustomerPortalEnabled: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/defaultCustomerRoles', () => ({
  provisionDefaultCustomerRoles: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerUrl', () => ({
  urlForCustomerOrg: (orgId: string, suffix: string) => mockUrlForCustomerOrg(orgId, suffix),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/i18n/server')
  return { ...actual, detectLocale: jest.fn(async () => 'en') }
})

jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({
    algorithm: 'bcrypt',
    hash: jest.fn(async () => 'unused'),
    equalizeTiming: jest.fn(async () => undefined),
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: typeof store.em, entity: unknown, where: Record<string, unknown>) => em.findOne(entity, where)),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const noopLogger = {
    error: (...args: unknown[]) => mockLoggerError(...args),
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  }
  return { createLogger: () => ({ child: () => noopLogger, ...noopLogger }) }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({
    reportError: (...args: unknown[]) => mockReportError(...args),
    captureTraceContext: () => ({}),
    continueTrace: (_carrier: unknown, _name: string, fn: () => unknown) => fn(),
  }),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

import { POST } from '@open-mercato/core/modules/customer_accounts/api/signup'
import signupEmailDeliveryHandler from '@open-mercato/core/modules/customer_accounts/workers/signupEmailDelivery'
import searchReindexCreatedHandler, { metadata as searchReindexCreatedMeta } from '@open-mercato/core/modules/customer_accounts/subscribers/search-reindex-created'

function postSignup(email: string) {
  return POST(new Request('https://portal.example.test/api/customer_accounts/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: 'Test Customer', tenantId, organizationId }),
  }))
}

describe('customer_accounts signup: blocked-transport & persistent-event boundary (#14973)', () => {
  let tmpDir: string
  let eventsTmpDir: string
  const originalEnv = { ...process.env }

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-queue-signup-email-'))
    eventsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-queue-signup-events-'))
    signupQueue = createQueue<CustomerSignupEmailJobPayload>(
      'customer-accounts-signup-email-delivery',
      'local',
      { baseDir: tmpDir },
    )
  })

  afterAll(async () => {
    await signupQueue.close()
    process.env = { ...originalEnv }
    fs.rmSync(tmpDir, { recursive: true, force: true })
    fs.rmSync(eventsTmpDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, APP_URL: 'https://portal.example.test', QUEUE_BASE_DIR: eventsTmpDir }
    store.reset()
    await signupQueue.clear()
  })

  it('answers 202 without hanging when sendEmail never finishes — even with OM_EVENTS_SINGLE_DELIVERY=false', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const heldTransport = createDeferred<void>()
    const persistentSubscriberSpy = jest.fn(async () => {
      await heldTransport.promise
    })
    const reindexSpy = jest.fn(async (...args: Parameters<typeof searchReindexCreatedHandler>) => searchReindexCreatedHandler(...args))
    const bus = createEventBus({ resolve: mockContainer.resolve as never, queueStrategy: 'local' })
    bus.on('customer_accounts.user.created', persistentSubscriberSpy, {
      persistent: true,
      id: 'test:slow-signup-subscriber',
    })
    bus.on(searchReindexCreatedMeta.event, reindexSpy as never, {
      persistent: searchReindexCreatedMeta.persistent,
      id: searchReindexCreatedMeta.id,
    })
    setGlobalEventBus(bus)

    mockSendEmail.mockImplementation(() => heldTransport.promise)

    const knownRes = await postSignup(knownEmail)
    expect(knownRes.status).toBe(202)
    expect(await knownRes.json()).toEqual({ ok: true })

    const freshRes = await postSignup(freshEmail)
    expect(freshRes.status).toBe(202)
    expect(await freshRes.json()).toEqual({ ok: true })

    // Simulate two simultaneous requests for the same brand-new email:
    // both pass the initial lookup before either inserts, so one wins and one hits UniqueConstraintViolationException.
    const originalFindByEmail = store.customerUserService.findByEmail
    let initialChecks = 0
    const bothChecked = createDeferred<void>()
    jest.spyOn(store.customerUserService, 'findByEmail').mockImplementation(async (email, targetTenantId) => {
      if (email === raceEmail && initialChecks < 2) {
        initialChecks += 1
        if (initialChecks === 2) bothChecked.resolve()
        await bothChecked.promise
        return null
      }
      return originalFindByEmail(email, targetTenantId)
    })

    const [firstRace, secondRace] = await Promise.all([postSignup(raceEmail), postSignup(raceEmail)])
    expect(firstRace.status).toBe(202)
    expect(secondRace.status).toBe(202)
    expect(await firstRace.json()).toEqual({ ok: true })
    expect(await secondRace.json()).toEqual({ ok: true })

    // Neither outbound email transport, persistent subscribers, nor search-reindex-created ran inline.
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(persistentSubscriberSpy).not.toHaveBeenCalled()
    expect(reindexSpy).not.toHaveBeenCalled()

    // Every one of the 4 requests queued exactly one job, with zero plaintext email or raw token on disk.
    const counts = await signupQueue.getJobCounts()
    expect(counts.waiting).toBe(4)
    const queueFiles = fs.readdirSync(tmpDir, { recursive: true })
      .map((entry) => path.join(tmpDir, String(entry)))
      .filter((entry) => fs.statSync(entry).isFile())
    const serialized = queueFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
    expect(serialized).not.toContain(knownEmail)
    expect(serialized).not.toContain(freshEmail)
    expect(serialized).not.toContain(raceEmail)
    expect(serialized).not.toContain('verificationToken')

    heldTransport.resolve()
  })

  it('does not scale response time with slow outbound email delivery across known, new, and concurrent requests', async () => {
    const holdMs = 4000
    const bus = createEventBus({ resolve: mockContainer.resolve as never, queueStrategy: 'local' })
    bus.on('customer_accounts.user.created', async () => {
      await new Promise((resolve) => setTimeout(resolve, holdMs))
    }, { persistent: true, id: 'test:delayed-subscriber' })
    setGlobalEventBus(bus)

    mockSendEmail.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, holdMs)))

    const knownStart = Date.now()
    await Promise.all([postSignup(knownEmail), postSignup(knownEmail)])
    const knownDuration = Date.now() - knownStart

    const freshStart = Date.now()
    await Promise.all([postSignup(freshEmail), postSignup(freshEmail)])
    const freshDuration = Date.now() - freshStart

    expect(knownDuration).toBeLessThan(holdMs / 2)
    expect(freshDuration).toBeLessThan(holdMs / 2)
  })

  it('drains queued verification and existing-account jobs, minting a single-use redeemable verification token', async () => {
    const bus = createEventBus({ resolve: mockContainer.resolve as never, queueStrategy: 'local' })
    setGlobalEventBus(bus)
    mockSendEmail.mockResolvedValue(undefined)

    expect((await postSignup(knownEmail)).status).toBe(202)
    expect((await postSignup(freshEmail)).status).toBe(202)

    // Process both queued jobs with the real worker handler and container resolver.
    const processed = await signupQueue.process(
      (job, ctx) => signupEmailDeliveryHandler(job, { ...ctx, resolve: mockContainer.resolve as never }),
      { limit: 2 },
    )
    expect(processed.processed).toBe(2)
    expect(processed.failed).toBe(0)

    expect(mockSendEmail).toHaveBeenCalledTimes(2)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: knownEmail,
      subject: 'You already have a portal account',
    }))
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: freshEmail,
      subject: 'Verify your portal account',
    }))

    expect(createVerificationSpy).toHaveBeenCalledTimes(1)
    const rawToken = await createVerificationSpy.mock.results[0]!.value
    expect(typeof rawToken).toBe('string')

    const firstRedemption = await tokenService.verifyEmailToken(rawToken, 'email_verification', tenantId)
    expect(firstRedemption).toMatchObject({ tenantId, organizationId })

    const secondRedemption = await tokenService.verifyEmailToken(rawToken, 'email_verification', tenantId)
    expect(secondRedemption).toBeNull()
  })

  it('retries a failed verification email delivery and still delivers a redeemable token', async () => {
    const bus = createEventBus({ resolve: mockContainer.resolve as never, queueStrategy: 'local' })
    setGlobalEventBus(bus)
    mockSendEmail.mockRejectedValueOnce(new Error('smtp timeout'))

    expect((await postSignup(freshEmail)).status).toBe(202)

    const firstAttempt = await signupQueue.process(
      (job, ctx) => signupEmailDeliveryHandler(job, { ...ctx, resolve: mockContainer.resolve as never }),
      { limit: 1 },
    )
    expect(firstAttempt.processed).toBe(0)
    expect(firstAttempt.failed).toBe(1)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'customer_accounts.signup_verification_email_failed' }),
    )

    mockSendEmail.mockResolvedValue(undefined)
    let retryAttempt = { processed: 0, failed: 0 }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      retryAttempt = await signupQueue.process(
        (job, ctx) => signupEmailDeliveryHandler(job, { ...ctx, resolve: mockContainer.resolve as never }),
        { limit: 1 },
      )
      if (retryAttempt.processed > 0 || retryAttempt.failed > 0) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(retryAttempt.processed).toBe(1)
    expect(retryAttempt.failed).toBe(0)
    expect(createVerificationSpy).toHaveBeenCalledTimes(2)

    const staleFirstToken = await createVerificationSpy.mock.results[0]!.value
    const retryToken = await createVerificationSpy.mock.results[1]!.value
    expect(await tokenService.verifyEmailToken(staleFirstToken, 'email_verification', tenantId)).toBeNull()
    const redeemed = await tokenService.verifyEmailToken(retryToken, 'email_verification', tenantId)
    expect(redeemed).toMatchObject({ tenantId, organizationId })
  }, 15_000)
})
