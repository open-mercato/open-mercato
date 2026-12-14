import { randomBytes, createHash } from 'node:crypto'
<<<<<<< HEAD
import { hash } from 'bcryptjs'
import { EntityManager } from '@mikro-orm/postgresql'
=======
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { EntityManager, LockMode } from '@mikro-orm/postgresql'
>>>>>>> 58e145205a (fix(onboarding): preserve pending signup credentials (#12048))
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { OnboardingRequest } from '../data/entities'
import type { OnboardingStartInput } from '../data/validators'
import { ONBOARDING_PROCESSING_LOCK_MS } from './provisioning-lease'

type CreateRequestOptions = {
  expiresInHours?: number
}

const RESEND_WINDOW_MS = 10 * 60 * 1000
const EMAIL_HASH_UNIQUE_CONSTRAINT = 'onboarding_requests_email_hash_unique'

export class OnboardingService {
  constructor(private readonly em: EntityManager) {}

  async createOrUpdateRequest(input: OnboardingStartInput, options: CreateRequestOptions = {}) {
    const expiresInHours = options.expiresInHours ?? 24
    const token = randomBytes(32).toString('hex')
    const tokenHash = hashToken(token)
<<<<<<< HEAD
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000)
    const now = new Date()
    const passwordHash = await hash(input.password, 10)
    const emailHash = hashForLookup(input.email)

    const existing = await findOneWithDecryption(this.em, OnboardingRequest, {
      $or: [
        { emailHash: { $in: lookupHashCandidates(input.email) } },
        { email: input.email, emailHash: null },
      ],
    })
    if (existing) {
      const lastSentAt = existing.lastEmailSentAt ?? existing.updatedAt ?? existing.createdAt
      if (['pending', 'processing'].includes(existing.status) && lastSentAt && lastSentAt.getTime() > Date.now() - 10 * 60 * 1000) {
        const remainingMs = 10 * 60 * 1000 - (Date.now() - lastSentAt.getTime())
        const waitMinutes = Math.max(1, Math.ceil(remainingMs / (60 * 1000)))
        throw new Error(`PENDING_REQUEST:${waitMinutes}`)
      }
      existing.tokenHash = tokenHash
      existing.status = 'pending'
      existing.firstName = input.firstName
      existing.lastName = input.lastName
      existing.organizationName = input.organizationName
      existing.locale = input.locale ?? existing.locale ?? 'en'
      existing.termsAccepted = true
      existing.marketingConsent = input.marketingConsent ?? false
      existing.passwordHash = passwordHash
      existing.emailHash = emailHash
      existing.expiresAt = expiresAt
      existing.completedAt = null
      existing.processingStartedAt = null
      existing.tenantId = null
      existing.organizationId = null
      existing.userId = null
      existing.lastEmailSentAt = now
      existing.preparationStartedAt = null
      existing.preparationCompletedAt = null
      existing.readyEmailSentAt = null
      await this.em.flush()
      return { request: existing, token }
    }

    const request = this.em.create(OnboardingRequest, {
      email: input.email,
      emailHash,
      tokenHash,
      status: 'pending',
      firstName: input.firstName,
      lastName: input.lastName,
      organizationName: input.organizationName,
      locale: input.locale ?? 'en',
      termsAccepted: true,
      marketingConsent: input.marketingConsent ?? false,
      passwordHash,
      expiresAt,
      processingStartedAt: null,
      lastEmailSentAt: now,
      createdAt: now,
      updatedAt: now,
=======
    const passwordHash = await getPasswordHasher().hash(input.password)
    const emailHash = hashForLookup(input.email)

    return this.em.transactional(async (em) => {
      const existing = await findOneWithDecryption(em, OnboardingRequest, {
        $or: [
          { emailHash: { $in: lookupHashCandidates(input.email) } },
          { email: input.email, emailHash: null },
        ],
      }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
      const now = new Date()
      const expiresAt = new Date(now.getTime() + expiresInHours * 60 * 60 * 1000)

      if (existing?.status === 'processing' && (
        existing.expiresAt > now ||
        existing.tenantId ||
        existing.organizationId ||
        existing.userId ||
        (existing.processingStartedAt && now.getTime() - existing.processingStartedAt.getTime() < ONBOARDING_PROCESSING_LOCK_MS)
      )) throw new Error('PENDING_REQUEST:1')

      if (existing?.status === 'pending') {
        const lastSentAt = existing.lastEmailSentAt ?? existing.updatedAt ?? existing.createdAt
        const remainingMs = RESEND_WINDOW_MS - (now.getTime() - lastSentAt.getTime())
        if (remainingMs > 0) throw new Error(`PENDING_REQUEST:${Math.ceil(remainingMs / (60 * 1000))}`)
        if (existing.expiresAt > now) {
          existing.tokenHash = tokenHash
          existing.expiresAt = expiresAt
          existing.lastEmailSentAt = now
          return { request: existing, token }
        }
      }

      const requestValues = {
        emailHash,
        tokenHash,
        status: 'pending' as const,
        firstName: input.firstName,
        lastName: input.lastName,
        organizationName: input.organizationName,
        locale: input.locale ?? existing?.locale ?? 'en',
        termsAccepted: true,
        marketingConsent: input.marketingConsent ?? false,
        termsDocumentId: options.termsSnapshot?.termsDocumentId ?? null,
        termsDocumentVersion: options.termsSnapshot?.termsDocumentVersion ?? null,
        termsDocumentContentHash: options.termsSnapshot?.termsDocumentContentHash ?? null,
        passwordHash,
        expiresAt,
        processingStartedAt: null,
        lastEmailSentAt: now,
      }

      if (existing) {
        Object.assign(existing, requestValues, {
          completedAt: null,
          tenantId: null,
          organizationId: null,
          userId: null,
          preparationStartedAt: null,
          preparationCompletedAt: null,
          readyEmailSentAt: null,
        })
        return { request: existing, token }
      }

      const request = em.create(OnboardingRequest, {
        ...requestValues,
        email: input.email,
        createdAt: now,
        updatedAt: now,
      })
      em.persist(request)
      return { request, token }
    }).catch((error: unknown) => {
      if (isUniqueViolation(error, EMAIL_HASH_UNIQUE_CONSTRAINT)) throw new Error('PENDING_REQUEST:1')
      throw error
>>>>>>> 58e145205a (fix(onboarding): preserve pending signup credentials (#12048))
    })
  }

  async findPendingByToken(token: string) {
    const tokenHash = hashToken(token)
    const now = new Date()
    return findOneWithDecryption(this.em, OnboardingRequest, {
      tokenHash,
      status: 'pending',
      expiresAt: { $gt: now } as any,
    })
  }

  async findByToken(token: string) {
    const tokenHash = hashToken(token)
    return findOneWithDecryption(this.em, OnboardingRequest, { tokenHash })
  }

  async findById(id: string) {
    return findOneWithDecryption(this.em, OnboardingRequest, { id })
  }

  async findLatestByTenantId(tenantId: string) {
    return findOneWithDecryption(
      this.em,
      OnboardingRequest,
      { tenantId, deletedAt: null },
      { orderBy: { updatedAt: 'DESC', createdAt: 'DESC' } },
      { tenantId, organizationId: null },
    )
  }

  async startProcessing(request: OnboardingRequest, startedAt: Date): Promise<boolean> {
    const claimedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'pending', tokenHash: request.tokenHash, expiresAt: { $gt: startedAt } },
      { status: 'processing', processingStartedAt: startedAt, updatedAt: new Date() },
    )
    if (claimedRows === 0) return false
    request.status = 'processing'
    request.processingStartedAt = startedAt
    return true
  }

  async resetProcessing(request: OnboardingRequest): Promise<boolean> {
    const revertedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'processing' },
      { status: 'pending', processingStartedAt: null, updatedAt: new Date() },
    )
    if (revertedRows === 0) return false
    request.status = 'pending'
    request.processingStartedAt = null
    return true
  }

  async updateProvisioningIds(request: OnboardingRequest, data: { tenantId: string; organizationId: string; userId: string }) {
    request.tenantId = data.tenantId
    request.organizationId = data.organizationId
    request.userId = data.userId
    await this.em.flush()
  }

  async markCompleted(request: OnboardingRequest, data: { tenantId: string; organizationId: string; userId: string }) {
    request.status = 'completed'
    request.completedAt = new Date()
    request.tenantId = data.tenantId
    request.organizationId = data.organizationId
    request.userId = data.userId
    request.processingStartedAt = null
    request.passwordHash = null
    await this.em.flush()
  }

  async clearLastEmailSent(request: OnboardingRequest) {
    await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, tokenHash: request.tokenHash },
      { lastEmailSentAt: null },
    )
    request.lastEmailSentAt = null
  }

  async markReadyEmailSent(request: OnboardingRequest, sentAt: Date) {
    request.readyEmailSentAt = sentAt
    await this.em.flush()
  }

  async claimPreparation(requestId: string, claimedAt: Date, staleBefore: Date): Promise<boolean> {
    const claimedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      {
        id: requestId,
        status: 'completed',
        preparationCompletedAt: null,
        $or: [
          { preparationStartedAt: null },
          { preparationStartedAt: { $lt: staleBefore } },
        ],
      },
      { preparationStartedAt: claimedAt, updatedAt: new Date() },
    )
    return claimedRows > 0
  }

  async renewPreparation(requestId: string, renewedAt: Date): Promise<boolean> {
    const renewedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      {
        id: requestId,
        status: 'completed',
        preparationCompletedAt: null,
        preparationStartedAt: { $ne: null },
      },
      { preparationStartedAt: renewedAt, updatedAt: new Date() },
    )
    return renewedRows > 0
  }

  async markPreparationCompleted(request: OnboardingRequest, completedAt: Date) {
    request.preparationCompletedAt = completedAt
    request.preparationStartedAt = null
    await this.em.flush()
  }
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}
