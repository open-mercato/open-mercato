import { createHash } from 'node:crypto'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { OnboardingRequest } from '../modules/onboarding/data/entities'
import { OnboardingService } from '../modules/onboarding/lib/service'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'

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
    passwordHash: null,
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
      if ('tenantId' in data) dbRow.tenantId = data.tenantId as string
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

    it('sets status to pending and stores no passwordHash on new request', async () => {
      const em = createMockEm()
      const service = new OnboardingService(em)
      await service.createOrUpdateRequest(makeStartInput())
      const createArgs = em.create.mock.calls[0][1]
      expect(createArgs.status).toBe('pending')
      expect(createArgs.passwordHash).toBeNull()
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

    it('resends verification while clearing any legacy passwordHash and retaining pending details until verified', async () => {
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        passwordHash: 'legacy-stranger-hash',
      })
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
        passwordHash: null,
        marketingConsent: false,
        tokenHash: hashToken(token),
      })
      expect(request.tokenHash).not.toBe(originalTokenHash)
      expect(em.flush).toHaveBeenCalledTimes(1)
    })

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
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        expiresAt: new Date(Date.now() - 1000),
        passwordHash: 'legacy-stranger-hash',
      })
      const service = new OnboardingService(createMockEm({ findOne: jest.fn().mockResolvedValue(existing) }))

      await expect(service.createOrUpdateRequest(makeStartInput({ organizationName: 'Fresh workspace' })))
        .resolves.toMatchObject({ request: { organizationName: 'Fresh workspace', passwordHash: null } })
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

  describe('terms snapshot', () => {
    const termsSnapshot = {
      termsDocumentId: 'doc-2',
      termsDocumentVersion: 2,
      termsDocumentContentHash: 'hash-2',
    }

    it('stores the terms snapshot on a new signup', async () => {
      const em = createMockEm()
      await new OnboardingService(em).createOrUpdateRequest(makeStartInput(), { termsSnapshot })
      expect(em.create.mock.calls[0][1]).toMatchObject(termsSnapshot)
    })

    it('stores the new terms snapshot when an expired signup is started again', async () => {
      const existing = makeRequest({
        lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000),
        expiresAt: new Date(Date.now() - 1000),
        termsDocumentId: 'doc-1',
        termsDocumentVersion: 1,
        termsDocumentContentHash: 'hash-1',
      })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const { request } = await new OnboardingService(em).createOrUpdateRequest(makeStartInput(), { termsSnapshot })
      expect(request).toMatchObject(termsSnapshot)
    })

    it('keeps the accepted terms snapshot when an active pending signup gets a reminder', async () => {
      const accepted = {
        termsDocumentId: 'doc-1',
        termsDocumentVersion: 1,
        termsDocumentContentHash: 'hash-1',
      }
      const existing = makeRequest({ lastEmailSentAt: new Date(Date.now() - 30 * 60 * 1000), ...accepted })
      const em = createMockEm({ findOne: jest.fn().mockResolvedValue(existing) })
      const { request } = await new OnboardingService(em).createOrUpdateRequest(makeStartInput(), { termsSnapshot })
      expect(request).toMatchObject(accepted)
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
      const claimedAt = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: claimedAt }
      const request = makeRequest({ passwordHash: 'secret', status: 'processing', processingStartedAt: claimedAt })
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const completed = await service.markCompleted(request, { tenantId: 't', organizationId: 'o', userId: 'u' })

      expect(completed).toBe(true)
      expect(dbRow.status).toBe('completed')
      expect(dbRow.processingStartedAt).toBeNull()
      expect(request.status).toBe('completed')
      expect(request.passwordHash).toBeNull()
    })

    it('does not complete a request whose processing lease moved to a newer run', async () => {
      const staleLease = new Date(Date.now() - 20 * 60 * 1000)
      const newerLease = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: newerLease, tenantId: 't-new' }
      const request = makeRequest({ status: 'processing', processingStartedAt: staleLease, passwordHash: 'hashed' })
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const completed = await service.markCompleted(request, { tenantId: 't-old', organizationId: 'o', userId: 'u' })

      expect(completed).toBe(false)
      expect(dbRow).toEqual({ id: 'req-1', status: 'processing', processingStartedAt: newerLease, tenantId: 't-new' })
      expect(request.status).toBe('processing')
      expect(request.passwordHash).toBe('hashed')
    })

    it('does not complete a request that was moved back to pending', async () => {
      const heldSince = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'pending', processingStartedAt: null }
      const request = makeRequest({ status: 'processing', processingStartedAt: heldSince })
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const completed = await service.markCompleted(request, { tenantId: 't', organizationId: 'o', userId: 'u' }, heldSince)

      expect(completed).toBe(false)
      expect(dbRow.status).toBe('pending')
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

    it('atomically persists owner-confirmed details and clears passwordHash when claiming', async () => {
      const nativeUpdate = jest.fn().mockResolvedValue(1)
      const service = new OnboardingService({ nativeUpdate } as unknown as EntityManager)
      const request = makeRequest({
        firstName: 'Stranger',
        lastName: 'First',
        organizationName: 'Stranger Org',
        passwordHash: 'legacy-stranger-hash',
      })
      const startedAt = new Date()

      const claimed = await service.startProcessing(
        request,
        startedAt,
        { firstName: 'Alice', lastName: 'Owner', organizationName: 'Alice Workspace' },
        { firstName: 'enc:Alice', lastName: 'enc:Owner', organizationName: 'enc:Alice Workspace' },
      )

      expect(claimed).toBe(true)
      expect(nativeUpdate).toHaveBeenCalledWith(
        OnboardingRequest,
        { id: request.id, status: 'pending', tokenHash: request.tokenHash, expiresAt: { $gt: startedAt } },
        expect.objectContaining({
          status: 'processing',
          processingStartedAt: startedAt,
          firstName: 'enc:Alice',
          lastName: 'enc:Owner',
          organizationName: 'enc:Alice Workspace',
          passwordHash: null,
        }),
      )
      expect(request).toMatchObject({
        status: 'processing',
        firstName: 'Alice',
        lastName: 'Owner',
        organizationName: 'Alice Workspace',
        passwordHash: null,
      })
    })
  })

  describe('renewProcessing (provisioning lease)', () => {
    it('renews the lease of a request that is still processing', async () => {
      const claimedAt = new Date(Date.now() - 30_000)
      const renewedAt = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: claimedAt }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: claimedAt })
      const service = new OnboardingService(createRowBackedEm(dbRow, request))

      const renewed = await service.renewProcessing('req-1', new Date(claimedAt.getTime()), renewedAt)

      expect(renewed).toBe(true)
      expect(dbRow.status).toBe('processing')
      expect(dbRow.processingStartedAt).toBe(renewedAt)
      expect(request.processingStartedAt).toBe(claimedAt)
    })

    it('does not touch a request a concurrent worker already completed', async () => {
      const dbRow: DbRow = { id: 'req-1', status: 'completed', processingStartedAt: null }
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const renewed = await service.renewProcessing('req-1', new Date(), new Date())

      expect(renewed).toBe(false)
      expect(dbRow.status).toBe('completed')
      expect(dbRow.processingStartedAt).toBeNull()
    })

    it('does not renew a request that a newer run reclaimed after a reset', async () => {
      const staleLease = new Date(Date.now() - 20 * 60 * 1000)
      const newerLease = new Date(Date.now() - 1000)
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: newerLease }
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const renewed = await service.renewProcessing('req-1', staleLease, new Date())

      expect(renewed).toBe(false)
      expect(dbRow.processingStartedAt).toBe(newerLease)
    })
  })

  describe('updateProvisioningIds', () => {
    it('refreshes the provisioning lease in the same write that persists the ids', async () => {
      const claimedAt = new Date(Date.now() - 10 * 60 * 1000)
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: claimedAt }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: claimedAt })
      const service = new OnboardingService(createRowBackedEm(dbRow, request))
      const before = Date.now()

      const heldSince = await service.updateProvisioningIds(request, { tenantId: 't-1', organizationId: 'o-1', userId: 'u-1' })

      expect(heldSince?.getTime()).toBeGreaterThanOrEqual(before)
      expect(dbRow.processingStartedAt).toBe(heldSince)
      expect(dbRow.tenantId).toBe('t-1')
      expect(request.tenantId).toBe('t-1')
      expect(request.processingStartedAt).toBe(heldSince)
    })

    it('does not record ids on a request a newer run reclaimed', async () => {
      const staleLease = new Date(Date.now() - 20 * 60 * 1000)
      const newerLease = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: newerLease, tenantId: null }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: staleLease })
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const heldSince = await service.updateProvisioningIds(request, { tenantId: 't-1', organizationId: 'o-1', userId: 'u-1' })

      expect(heldSince).toBeNull()
      expect(dbRow.tenantId).toBeNull()
      expect(dbRow.processingStartedAt).toBe(newerLease)
      expect(request.tenantId).toBeNull()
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
      const claimedAt = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: claimedAt }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: new Date(claimedAt.getTime()) })
      const em = createRowBackedEm(dbRow, request)
      const service = new OnboardingService(em)

      const reverted = await service.resetProcessing(request)

      expect(reverted).toBe(true)
      expect(dbRow.status).toBe('pending')
      expect(dbRow.processingStartedAt).toBeNull()
    })

    it('does not revert a request that a newer run reclaimed', async () => {
      const newerLease = new Date()
      const dbRow: DbRow = { id: 'req-1', status: 'processing', processingStartedAt: newerLease }
      const request = makeRequest({ id: 'req-1', status: 'processing', processingStartedAt: new Date(Date.now() - 60_000) })
      const service = new OnboardingService(createRowBackedEm(dbRow))

      const reverted = await service.resetProcessing(request)

      expect(reverted).toBe(false)
      expect(dbRow.status).toBe('processing')
      expect(dbRow.processingStartedAt).toBe(newerLease)
    })
  })
})

describe('deferred preparation lifecycle binding', () => {
  function readyRequest() {
    return makeRequest({ tenantId: 'tenant', organizationId: 'org', status: 'completed', preparationCompletedAt: new Date() })
  }

  function readyEmailManager(request: OnboardingRequest) {
    const matches = (where: Record<string, unknown>): boolean => Object.entries(where).every(([key, expected]) => {
      if (key === '$or') return (expected as Record<string, unknown>[]).some(matches)
      const actual = (request as unknown as Record<string, unknown>)[key] ?? null
      if (expected !== null && typeof expected === 'object' && !(expected instanceof Date)) {
        if ('$ne' in expected) return !sameValue(actual, expected.$ne)
        if ('$lt' in expected) return actual instanceof Date && expected.$lt instanceof Date && actual < expected.$lt
      }
      return sameValue(actual, expected)
    })
    const em = {
      nativeUpdate: jest.fn(async (_entity: unknown, where: Record<string, unknown>, changes: Record<string, unknown>) => {
        if (!matches(where)) return 0
        Object.assign(request, changes)
        return 1
      }),
      findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => matches(where) ? request : null),
      fork: jest.fn(),
      transactional: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    return em
  }

  it('claims a ready email without holding a transaction while delivery waits and rejects a duplicate sender', async () => {
    const request = readyRequest()
    const em = readyEmailManager(request)
    const service = new OnboardingService(em as unknown as EntityManager)
    const entered = Promise.withResolvers<void>()
    const delivery = Promise.withResolvers<void>()
    const deliver = jest.fn(async () => { entered.resolve(); await delivery.promise })
    const pending = service.deliverReadyEmailOnce(request, deliver)
    await entered.promise
    try {
      expect(request.processingStartedAt).toBeInstanceOf(Date)
      expect(em.transactional).not.toHaveBeenCalled()
      expect(await service.deliverReadyEmailOnce(request, deliver)).toBe(false)
      expect(deliver).toHaveBeenCalledTimes(1)
    } finally {
      delivery.resolve()
    }
    expect(await pending).toBe(true)
    expect(request.readyEmailSentAt).toBeInstanceOf(Date)
    expect(request.processingStartedAt).toBeNull()
    expect(await service.deliverReadyEmailOnce(request, deliver)).toBe(false)
  })

  it('releases only its own failed delivery claim so a retry can send', async () => {
    const request = readyRequest()
    const em = readyEmailManager(request)
    const service = new OnboardingService(em as unknown as EntityManager)
    const deliver = jest.fn().mockRejectedValueOnce(new Error('delivery failed')).mockResolvedValue(undefined)
    await expect(service.deliverReadyEmailOnce(request, deliver)).rejects.toThrow('delivery failed')
    expect(request.processingStartedAt).toBeNull()
    expect(request.readyEmailSentAt).toBeNull()
    expect(await service.deliverReadyEmailOnce(request, deliver)).toBe(true)
  })

  it('reclaims a crashed stale delivery and preserves a replacement claim after ownership loss', async () => {
    const request = readyRequest()
    request.processingStartedAt = new Date(0)
    const em = readyEmailManager(request)
    const service = new OnboardingService(em as unknown as EntityManager)
    const replacement = new Date(Date.now() + 10_000)
    await expect(service.deliverReadyEmailOnce(request, async () => {
      request.processingStartedAt = replacement
    })).rejects.toThrow('PROVISIONING_LEASE_LOST')
    expect(request.processingStartedAt).toBe(replacement)
    expect(request.readyEmailSentAt).toBeNull()
  })

  it('renews a slow delivery so another caller cannot reclaim it after the stale window', async () => {
    jest.useFakeTimers()
    const request = readyRequest()
    const em = readyEmailManager(request)
    const service = new OnboardingService(em as unknown as EntityManager)
    const entered = Promise.withResolvers<void>()
    const delivery = Promise.withResolvers<void>()
    const deliver = jest.fn(async () => { entered.resolve(); await delivery.promise })
    const pending = service.deliverReadyEmailOnce(request, deliver)
    try {
      await entered.promise
      await jest.advanceTimersByTimeAsync(70_000)
      expect(await service.deliverReadyEmailOnce(request, deliver)).toBe(false)
      expect(deliver).toHaveBeenCalledTimes(1)
    } finally {
      delivery.resolve()
      await pending
      jest.useRealTimers()
    }
    expect(request.readyEmailSentAt).toBeInstanceOf(Date)
  })

  it('binds claim and heartbeat updates to the persisted request generation and workspace', async () => {
    const nativeUpdate = jest.fn().mockResolvedValue(1)
    const service = new OnboardingService({ nativeUpdate } as unknown as EntityManager)
    const binding = { tenantId: 'tenant-a', organizationId: 'org-a', tokenHash: 'verified-token-hash' }
    const now = new Date()
    await service.claimPreparation('req-1', now, new Date(0), binding)
    await service.renewPreparation('req-1', now, binding)
    for (const call of nativeUpdate.mock.calls) {
      expect(call[1]).toMatchObject({ id: 'req-1', status: 'completed', preparationCompletedAt: null, ...binding })
    }
  })

  it('cannot complete a request generation that changed after its last read', async () => {
    const nativeUpdate = jest.fn().mockResolvedValue(0)
    const service = new OnboardingService({ nativeUpdate } as unknown as EntityManager)
    const request = makeRequest({ status: 'completed', tenantId: 'tenant-a', organizationId: 'org-a', preparationStartedAt: new Date() })
    await service.markPreparationCompleted(request, new Date())
    expect(nativeUpdate).toHaveBeenCalledWith(OnboardingRequest, {
      id: request.id, tokenHash: request.tokenHash, tenantId: 'tenant-a', organizationId: 'org-a',
      status: 'completed', preparationCompletedAt: null, deletedAt: null,
    }, expect.objectContaining({ preparationCompletedAt: expect.any(Date), preparationStartedAt: null }))
    expect(request.preparationCompletedAt).toBeNull()
    expect(request.preparationStartedAt).not.toBeNull()
  })
})
