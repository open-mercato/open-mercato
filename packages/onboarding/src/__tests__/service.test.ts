import { createHash } from 'node:crypto'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { OnboardingRequest } from '../modules/onboarding/data/entities'
import { OnboardingService } from '../modules/onboarding/lib/service'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed_password'),
}))

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function makeRequest(overrides: Record<string, unknown> = {}) {
  return Object.assign(new OnboardingRequest(), {
    id: 'req-1',
    email: 'user@example.com',
    tokenHash: hashToken('some-token'),
    status: 'pending',
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    locale: 'en',
    termsAccepted: true,
    marketingConsent: false,
    passwordHash: 'hashed',
    expiresAt: new Date(Date.now() + 86400000),
    completedAt: null,
    processingStartedAt: null,
    tenantId: null,
    organizationId: null,
    userId: null,
    lastEmailSentAt: null,
    preparationCompletedAt: null,
    readyEmailSentAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  })
}

function makeStartInput(overrides: Record<string, unknown> = {}) {
  return {
    email: 'user@example.com',
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    password: 'Secret1!',
    confirmPassword: 'Secret1!',
    termsAccepted: true as const,
    marketingConsent: false,
    ...overrides,
  }
}

type MockEm = EntityManager & {
  findOne: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  flush: jest.Mock
  nativeUpdate: jest.Mock
}

function createMockEm(overrides: Record<string, unknown> = {}): MockEm {
  const flush = jest.fn().mockResolvedValue(undefined)
  const nativeUpdate = jest.fn().mockResolvedValue(1)
  const persist = jest.fn(function persist(this: unknown) {
    return { flush }
  })
  const em = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation((_entity: unknown, data: Record<string, unknown>) => data),
    persist,
    flush,
    nativeUpdate,
    transactional: jest.fn(async (callback: (manager: EntityManager) => Promise<unknown>) => {
      const result = await callback(em)
      await flush()
      return result
    }),
    ...overrides,
  } as unknown as MockEm
  return em
}

type DbRow = {
  id: string
  status: string
  processingStartedAt: Date | null
  tenantId?: string | null
  tokenHash?: string
  expiresAt?: Date
}

function sameValue(left: unknown, right: unknown) {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()
  return left === right
}

// EntityManager mock backed by a single persisted row. `nativeUpdate` honours the
// status guard in its WHERE clause (so it returns 0 when the row has already moved
// on), while `flush` writes the tracked managed entity's scalars back to the row —
// reproducing MikroORM's last-write-wins behaviour for the unconditional code path.
function createRowBackedEm(dbRow: DbRow, trackedEntity?: OnboardingRequest): EntityManager {
  const flush = jest.fn(async () => {
    if (!trackedEntity) return
    dbRow.status = trackedEntity.status
    dbRow.processingStartedAt = trackedEntity.processingStartedAt ?? null
  })
  const nativeUpdate = jest.fn(
    async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      const matches = Object.entries(where).every(([key, value]) => {
        if (key === 'expiresAt' && value && typeof value === 'object' && '$gt' in value && value.$gt instanceof Date) {
          return dbRow.expiresAt != null && dbRow.expiresAt > value.$gt
        }
        return sameValue((dbRow as unknown as Record<string, unknown>)[key] ?? null, value)
      })
      if (!matches) return 0
      if ('status' in data) dbRow.status = data.status as string
      if ('processingStartedAt' in data) dbRow.processingStartedAt = (data.processingStartedAt as Date | null) ?? null
      return 1
    },
  )
  return {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn(),
    persist: jest.fn(() => ({ flush })),
    flush,
    nativeUpdate,
  } as unknown as EntityManager
}

describe('OnboardingService', () => {
  describe('createOrUpdateRequest', () => {
    it('creates a new pending request when no existing email found', async () => {
      const em = createMockEm()
      const service = new OnboardingService(em)
      const result = await service.createOrUpdateRequest(makeStartInput())
      expect(em.create).toHaveBeenCalledTimes(1)
      expect(em.persist).toHaveBeenCalledTimes(1)
      expect(em.flush).toHaveBeenCalledTimes(1)
      expect(result.request).toBeDefined()
      expect(result.token).toBeDefined()
      expect(result.token.length).toBe(64)
    })

    it('sets status to pending on new request', async () => {
      const em = createMockEm()
      const service = new OnboardingService(em)
      const result = await service.createOrUpdateRequest(makeStartInput())
      const createArgs = em.create.mock.calls[0][1]
      expect(createArgs.status).toBe('pending')
      expect(createArgs.emailHash).toBe(hashForLookup('user@example.com'))
    })

    it('looks up encrypted and legacy plaintext emails without querying ciphertext as plaintext', async () => {
      const em = createMockEm()
      const service = new OnboardingService(em)

      await service.createOrUpdateRequest(makeStartInput())

      expect(em.findOne).toHaveBeenCalledWith(OnboardingRequest, {
        $or: [
          { emailHash: { $in: lookupHashCandidates('user@example.com') } },
          { email: 'user@example.com', emailHash: null },
        ],
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    })

    it('throws PENDING_REQUEST when within cooldown', async () => {
      const existing = makeRequest({ status: 'pending', lastEmailSentAt: new Date(Date.now() - 2 * 60 * 1000) })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)
      await expect(service.createOrUpdateRequest(makeStartInput())).rejects.toThrow(/^PENDING_REQUEST:\d+$/)
    })

    it('resends verification while retaining the pending signup details', async () => {
      const existing = makeRequest({ lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000) })
      const originalTokenHash = existing.tokenHash
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      const { request, token } = await service.createOrUpdateRequest(makeStartInput({
        organizationName: 'Updated workspace',
        marketingConsent: true,
      }))

      expect(request).toMatchObject({
        status: 'pending',
        organizationName: 'Acme Corp',
        passwordHash: 'hashed',
        marketingConsent: false,
        tokenHash: hashToken(token),
      })
      expect(request.tokenHash).not.toBe(originalTokenHash)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

<<<<<<< HEAD
    it('allows a fresh signup when the pending request has expired', async () => {
=======
    it('clears pre-seeded marketing consent when a later signup omits consent after the resend cooldown (#14966)', async () => {
      const labelHash = createHash('sha256').update('Marketing consent label').digest('hex')
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      const originalTokenHash = existing.tokenHash
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      const { request, token } = await service.createOrUpdateRequest(makeStartInput({
        marketingConsent: false,
      }))

      expect(request).toMatchObject({
        status: 'pending',
        marketingConsent: false,
        marketingLabelHash: null,
        tokenHash: hashToken(token),
      })
      expect(request.tokenHash).not.toBe(originalTokenHash)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('clears pre-seeded marketing consent and preserves resend throttling when a later signup omits consent within cooldown (#14966)', async () => {
      const labelHash = createHash('sha256').update('Marketing consent label').digest('hex')
      const originalTokenHash = hashToken('stranger-token')
      const lastEmailSentAt = new Date(Date.now() - 2 * 60 * 1000)
      const existing = makeRequest({
        tokenHash: originalTokenHash,
        lastEmailSentAt,
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      await expect(service.createOrUpdateRequest(makeStartInput({
        marketingConsent: false,
      }))).rejects.toThrow(/^PENDING_REQUEST:\d+$/)

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: existing.id, status: 'pending', expiresAt: { $gt: expect.any(Date) } },
        { marketingConsent: false, marketingLabelHash: null, updatedAt: expect.any(Date) },
      )
      expect(existing).toMatchObject({
        status: 'pending',
        marketingConsent: false,
        marketingLabelHash: null,
        tokenHash: originalTokenHash,
        lastEmailSentAt,
      })
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('clears pre-seeded marketing consent within cooldown without bumping updatedAt when lastEmailSentAt is null (#14966)', async () => {
      const labelHash = createHash('sha256').update('Marketing consent label').digest('hex')
      const originalUpdatedAt = new Date(Date.now() - 9 * 60 * 1000)
      const existing = makeRequest({
        lastEmailSentAt: null,
        updatedAt: originalUpdatedAt,
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      await expect(service.createOrUpdateRequest(makeStartInput({
        marketingConsent: false,
      }))).rejects.toThrow(/^PENDING_REQUEST:\d+$/)

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: existing.id, status: 'pending', expiresAt: { $gt: expect.any(Date) } },
        { marketingConsent: false, marketingLabelHash: null },
      )
      expect(existing).toMatchObject({
        marketingConsent: false,
        marketingLabelHash: null,
        updatedAt: originalUpdatedAt,
      })
    })

    it('clears pre-seeded marketing consent within cooldown when the wording hash differs (#14966)', async () => {
      const strangerLabelHash = createHash('sha256').update('Stranger locale wording').digest('hex')
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 2 * 60 * 1000),
        marketingConsent: true,
        marketingLabelHash: strangerLabelHash,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      await expect(service.createOrUpdateRequest(
        makeStartInput({ marketingConsent: true }),
        { renderedMarketingLabel: 'Owner locale wording' },
      )).rejects.toThrow(/^PENDING_REQUEST:\d+$/)

      expect(em.nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: existing.id, status: 'pending', expiresAt: { $gt: expect.any(Date) } },
        { marketingConsent: false, marketingLabelHash: null, updatedAt: expect.any(Date) },
      )
      expect(existing).toMatchObject({
        marketingConsent: false,
        marketingLabelHash: null,
      })
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('preserves marketing consent within cooldown when the resubmission agrees on the same wording hash (#14966)', async () => {
      const label = 'Same marketing wording'
      const labelHash = createHash('sha256').update(label).digest('hex')
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 2 * 60 * 1000),
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      await expect(service.createOrUpdateRequest(
        makeStartInput({ marketingConsent: true }),
        { renderedMarketingLabel: label },
      )).rejects.toThrow(/^PENDING_REQUEST:\d+$/)

      expect(existing).toMatchObject({
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('preserves marketing consent on resend after cooldown when both requests agree on the same wording hash (#14966)', async () => {
      const label = 'Same marketing wording'
      const labelHash = createHash('sha256').update(label).digest('hex')
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const service = new OnboardingService(em)

      const { request } = await service.createOrUpdateRequest(
        makeStartInput({ marketingConsent: true }),
        { renderedMarketingLabel: label },
      )

      expect(request).toMatchObject({
        marketingConsent: true,
        marketingLabelHash: labelHash,
      })
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

    it('allows a fresh signup without storing a passwordHash when the pending request has expired', async () => {
>>>>>>> 667c8f8e8c (fix(onboarding): clear pre-seeded marketing consent when subsequent signup disagrees (#15018))
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        expiresAt: new Date(Date.now() - 1000),
      })
      const service = new OnboardingService(createMockEm({ findOne: jest.fn().mockResolvedValue(existing) }))

      await expect(service.createOrUpdateRequest(makeStartInput({ organizationName: 'Fresh workspace' })))
        .resolves.toMatchObject({ request: { organizationName: 'Fresh workspace', passwordHash: 'hashed_password' } })
    })

    it('keeps processing active when a resend arrives during provisioning', async () => {
      const processingStartedAt = new Date(Date.now() - 60 * 1000)
      const existing = makeRequest({
        status: 'processing',
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        processingStartedAt,
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })

      await expect(new OnboardingService(em).createOrUpdateRequest(makeStartInput()))
        .rejects.toThrow(/^PENDING_REQUEST:\d+$/)
      expect(existing).toMatchObject({ status: 'processing', processingStartedAt, tokenHash: hashToken('some-token') })
      expect(em.flush).not.toHaveBeenCalled()
    })
  })

  describe('concurrent first signups', () => {
    it('treats a lost insert race on the email hash as a pending request', async () => {
      const raceError = Object.assign(new Error('duplicate key value violates unique constraint "onboarding_requests_email_hash_unique"'), { code: '23505' })
      const em = createMockEm({ transactional: jest.fn().mockRejectedValue(raceError) })

      await expect(new OnboardingService(em).createOrUpdateRequest(makeStartInput()))
        .rejects.toThrow('PENDING_REQUEST:1')
    })

    it('retries once after an email hash insert race and clears conflicting marketing consent on the winning row (#14966)', async () => {
      const raceError = Object.assign(new Error('duplicate key value violates unique constraint "onboarding_requests_email_hash_unique"'), { code: '23505' })
      const winner = makeRequest({
        lastEmailSentAt: new Date(),
        marketingConsent: true,
        marketingLabelHash: createHash('sha256').update('Stranger wording').digest('hex'),
      })
      const findOne = jest.fn().mockResolvedValue(winner)
      const em = createMockEm({ findOne })
      let attempt = 0
      em.transactional = jest.fn(async (callback: (manager: EntityManager) => Promise<unknown>) => {
        attempt += 1
        if (attempt === 1) throw raceError
        const result = await callback(em)
        await em.flush()
        return result
      }) as unknown as EntityManager['transactional']

      await expect(new OnboardingService(em).createOrUpdateRequest(makeStartInput({ marketingConsent: false })))
        .rejects.toThrow(/^PENDING_REQUEST:\d+$/)

      expect(attempt).toBe(2)
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: winner.id, status: 'pending', expiresAt: { $gt: expect.any(Date) } },
        { marketingConsent: false, marketingLabelHash: null, updatedAt: expect.any(Date) },
      )
      expect(winner).toMatchObject({
        marketingConsent: false,
        marketingLabelHash: null,
      })
    })

    it('rethrows other unique violations', async () => {
      const otherError = Object.assign(new Error('duplicate key value violates unique constraint "onboarding_requests_token_hash_unique"'), { code: '23505' })
      const em = createMockEm({ transactional: jest.fn().mockRejectedValue(otherError) })

      await expect(new OnboardingService(em).createOrUpdateRequest(makeStartInput())).rejects.toBe(otherError)
    })
  })

  describe('clearLastEmailSent', () => {
    it('persists through a direct update bound to the current token', async () => {
      const request = makeRequest({ lastEmailSentAt: new Date() })
      const nativeUpdate = jest.fn().mockResolvedValue(1)
      const em = createMockEm({ nativeUpdate })

      await new OnboardingService(em).clearLastEmailSent(request)

      expect(nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: 'req-1', tokenHash: request.tokenHash },
        { lastEmailSentAt: null },
      )
      expect(request.lastEmailSentAt).toBeNull()
      expect(em.flush).not.toHaveBeenCalled()
    })
  })

  describe('findPendingByToken', () => {
    it('queries with hashed token', async () => {
      const em = createMockEm()
      const service = new OnboardingService(em)
      await service.findPendingByToken('abc123def456')
      const args = em.findOne.mock.calls[0]
      expect(args[1]).toMatchObject({ tokenHash: hashToken('abc123def456'), status: 'pending' })
    })
  })

  describe('markCompleted', () => {
    it('sets status to completed and clears passwordHash', async () => {
      const request = makeRequest({ passwordHash: 'secret' })
      const em = createMockEm()
      const service = new OnboardingService(em)
      await service.markCompleted(request, { tenantId: 't', organizationId: 'o', userId: 'u' })
      expect(request.status).toBe('completed')
      expect(request.passwordHash).toBeNull()
      expect(em.flush).toHaveBeenCalled()
    })
  })

  // Regression coverage for #2742: two concurrent verify requests carrying the same
  // token must not corrupt the persisted state. The fix makes the pending→processing
  // transition an atomic claim and the processing→pending reset conditional, so a
  // request that lost the race can never clobber a sibling that already completed.
  describe('startProcessing (atomic claim, #2742)', () => {
    it('lets only one concurrent caller claim a pending request', async () => {
      const requestA = makeRequest({ id: 'req-1', status: 'pending', processingStartedAt: null })
      const requestB = makeRequest({ id: 'req-1', status: 'pending', processingStartedAt: null })
      const dbRow: DbRow = {
        id: requestA.id,
        status: 'pending',
        processingStartedAt: null,
        tokenHash: requestA.tokenHash,
        expiresAt: requestA.expiresAt,
      }
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const claimedA = await service.startProcessing(requestA, new Date())
      const claimedB = await service.startProcessing(requestB, new Date())

      expect(claimedA).toBe(true)
      expect(claimedB).toBe(false)
      expect(dbRow.status).toBe('processing')
    })

    it.each([
      { tokenHash: hashToken('renewed-verification') },
      { expiresAt: new Date(0) },
    ])('leaves the signup pending after a change to the token or expiry', async (changes) => {
      const request = makeRequest()
      const dbRow: DbRow = {
        id: request.id,
        status: 'pending',
        processingStartedAt: null,
        tokenHash: request.tokenHash,
        expiresAt: request.expiresAt,
        ...changes,
      }
      const service = new OnboardingService(createRowBackedEm(dbRow))

      await expect(service.startProcessing(request, new Date())).resolves.toBe(false)
      expect(dbRow.status).toBe('pending')
    })
  })

  describe('resetProcessing (conditional revert, #2742)', () => {
    it('does not revert a request a concurrent worker already completed', async () => {
      // A sibling worker already advanced the persisted row to 'completed'.
      const dbRow: DbRow = { id: 'req-1', status: 'completed', processingStartedAt: null }
      // This worker still holds an in-memory copy it believes is 'processing'.
      const staleRequest = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: new Date() })
      const em = createRowBackedEm(dbRow, staleRequest)
      const service = new OnboardingService(em)

      const reverted = await service.resetProcessing(staleRequest)

      expect(reverted).toBe(false)
      expect(dbRow.status).toBe('completed')
    })

    it('reverts a request that is still processing', async () => {
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: new Date() }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: new Date() })
      const em = createRowBackedEm(dbRow, request)
      const service = new OnboardingService(em)

      const reverted = await service.resetProcessing(request)

      expect(reverted).toBe(true)
      expect(dbRow.status).toBe('pending')
      expect(dbRow.processingStartedAt).toBeNull()
    })
  })
})
