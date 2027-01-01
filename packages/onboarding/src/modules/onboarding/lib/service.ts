import { randomBytes, createHash } from 'node:crypto'
import { EntityManager, LockMode } from '@mikro-orm/postgresql'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { OnboardingRequest } from '../data/entities'
import type { OnboardingStartInput } from '../data/validators'
import { ONBOARDING_PROCESSING_LOCK_MS, PROVISIONING_LEASE_STALE_MS, ProvisioningLeaseLostError, startProvisioningLeaseHeartbeat } from './provisioning-lease'

export type OnboardingTermsSnapshot = {
  termsDocumentId: string | null
  termsDocumentVersion: number | null
  termsDocumentContentHash: string | null
}

export type ConfirmedOnboardingDetails = {
  firstName: string
  lastName: string
  organizationName: string
}

type CreateRequestOptions = {
  renderedMarketingLabel?: string
  expiresInHours?: number
  termsSnapshot?: OnboardingTermsSnapshot | null
}

const RESEND_WINDOW_MS = 10 * 60 * 1000
const EMAIL_HASH_UNIQUE_CONSTRAINT = 'onboarding_requests_email_hash_unique'

export class OnboardingService {
  constructor(private readonly em: EntityManager) {}

  async createOrUpdateRequest(input: OnboardingStartInput, options: CreateRequestOptions = {}) {
    const expiresInHours = options.expiresInHours ?? 24
    const token = randomBytes(32).toString('hex')
    const tokenHash = hashToken(token)
    const emailHash = hashForLookup(input.email)
    const incomingMarketingConsent = input.marketingConsent === true
    const incomingMarketingLabelHash = incomingMarketingConsent && options.renderedMarketingLabel
      ? createHash('sha256').update(options.renderedMarketingLabel).digest('hex')
      : null

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let outcome:
        | { request: OnboardingRequest; token: string }
        | {
            throttledMinutes: number
            clearedConsent: { request: OnboardingRequest; updatedAt?: Date } | null
          }
      try {
        outcome = await this.em.transactional(async (em) => {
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
            const hasMatchingMarketingConsent =
              existing.marketingConsent === true
              && incomingMarketingConsent
              && Boolean(existing.marketingLabelHash)
              && existing.marketingLabelHash === incomingMarketingLabelHash

            if (remainingMs > 0) {
              const throttledMinutes = Math.ceil(remainingMs / (60 * 1000))
              if (existing.expiresAt > now && existing.marketingConsent === true && !hasMatchingMarketingConsent) {
                const updatedAt = existing.lastEmailSentAt ? now : undefined
                const clearedRows = await em.nativeUpdate(
                  OnboardingRequest,
                  { id: existing.id, status: 'pending', expiresAt: { $gt: now } },
                  {
                    marketingConsent: false,
                    marketingLabelHash: null,
                    ...(updatedAt ? { updatedAt } : {}),
                  },
                )
                return {
                  throttledMinutes,
                  clearedConsent: clearedRows > 0 ? { request: existing, updatedAt } : null,
                }
              }
              throw new Error(`PENDING_REQUEST:${throttledMinutes}`)
            }
            if (existing.expiresAt > now) {
              existing.tokenHash = tokenHash
              existing.expiresAt = expiresAt
              existing.lastEmailSentAt = now
              existing.passwordHash = null
              if (!hasMatchingMarketingConsent) {
                existing.marketingConsent = false
                existing.marketingLabelHash = null
              }
              return { request: existing, token }
            }
          }

          if (incomingMarketingConsent && !options.renderedMarketingLabel) {
            throw new Error('[internal] Missing server-rendered onboarding marketing label')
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
            marketingConsent: incomingMarketingConsent,
            marketingLabelHash: incomingMarketingLabelHash,
            termsDocumentId: options.termsSnapshot?.termsDocumentId ?? null,
            termsDocumentVersion: options.termsSnapshot?.termsDocumentVersion ?? null,
            termsDocumentContentHash: options.termsSnapshot?.termsDocumentContentHash ?? null,
            passwordHash: null,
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
        })
      } catch (error: unknown) {
        if (isUniqueViolation(error, EMAIL_HASH_UNIQUE_CONSTRAINT)) {
          if (attempt === 0) continue
          throw new Error('PENDING_REQUEST:1')
        }
        throw error
      }

      if ('throttledMinutes' in outcome) {
        if (outcome.clearedConsent) {
          outcome.clearedConsent.request.marketingConsent = false
          outcome.clearedConsent.request.marketingLabelHash = null
          if (outcome.clearedConsent.updatedAt) {
            outcome.clearedConsent.request.updatedAt = outcome.clearedConsent.updatedAt
          }
        }
        throw new Error(`PENDING_REQUEST:${outcome.throttledMinutes}`)
      }
      return outcome
    }

    throw new Error('PENDING_REQUEST:1')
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
    return findOneWithDecryption(this.em, OnboardingRequest, { id }, { refresh: true })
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

  async startProcessing(
    request: OnboardingRequest,
    startedAt: Date,
    confirmedDetails?: ConfirmedOnboardingDetails,
    persistedDetails?: ConfirmedOnboardingDetails,
  ): Promise<boolean> {
    const detailsToPersist = persistedDetails ?? confirmedDetails
    const claimedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'pending', tokenHash: request.tokenHash, expiresAt: { $gt: startedAt } },
      {
        status: 'processing',
        processingStartedAt: startedAt,
        ...(detailsToPersist ? {
          firstName: detailsToPersist.firstName,
          lastName: detailsToPersist.lastName,
          organizationName: detailsToPersist.organizationName,
          passwordHash: null,
        } : {}),
        updatedAt: new Date(),
      },
    )
    if (claimedRows === 0) return false
    request.status = 'processing'
    request.processingStartedAt = startedAt
    if (confirmedDetails) {
      request.firstName = confirmedDetails.firstName
      request.lastName = confirmedDetails.lastName
      request.organizationName = confirmedDetails.organizationName
      request.passwordHash = null
    }
    return true
  }

  async renewProcessing(requestId: string, heldSince: Date, renewedAt: Date): Promise<boolean> {
    const renewedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: requestId, status: 'processing', processingStartedAt: heldSince },
      { processingStartedAt: renewedAt, updatedAt: new Date() },
    )
    return renewedRows > 0
  }

  async resetProcessing(
    request: OnboardingRequest,
    heldSince: Date | null = request.processingStartedAt ?? null,
  ): Promise<boolean> {
    const revertedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'processing', processingStartedAt: heldSince },
      { status: 'pending', processingStartedAt: null, updatedAt: new Date() },
    )
    if (revertedRows === 0) return false
    request.status = 'pending'
    request.processingStartedAt = null
    return true
  }

  async updateProvisioningIds(
    request: OnboardingRequest,
    data: { tenantId: string; organizationId: string; userId: string },
  ): Promise<Date | null> {
    const renewedAt = new Date()
    const updatedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'processing', processingStartedAt: request.processingStartedAt ?? null },
      { ...data, processingStartedAt: renewedAt, updatedAt: new Date() },
    )
    if (updatedRows === 0) return null
    request.tenantId = data.tenantId
    request.organizationId = data.organizationId
    request.userId = data.userId
    request.processingStartedAt = renewedAt
    return renewedAt
  }

  async markCompleted(
    request: OnboardingRequest,
    data: { tenantId: string; organizationId: string; userId: string },
    heldSince: Date | null = request.processingStartedAt ?? null,
  ): Promise<boolean> {
    const completedAt = new Date()
    const completedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, status: 'processing', processingStartedAt: heldSince },
      {
        ...data,
        status: 'completed',
        completedAt,
        processingStartedAt: null,
        passwordHash: null,
        updatedAt: new Date(),
      },
    )
    if (completedRows === 0) return false
    request.status = 'completed'
    request.completedAt = completedAt
    request.tenantId = data.tenantId
    request.organizationId = data.organizationId
    request.userId = data.userId
    request.processingStartedAt = null
    request.passwordHash = null
    return true
  }

  async clearLastEmailSent(request: OnboardingRequest) {
    await this.em.nativeUpdate(
      OnboardingRequest,
      { id: request.id, tokenHash: request.tokenHash },
      { lastEmailSentAt: null },
    )
    request.lastEmailSentAt = null
  }

  async deliverReadyEmailOnce(request: OnboardingRequest, deliver: (current: OnboardingRequest) => Promise<void>) {
    const binding = {
      id: request.id,
      tokenHash: request.tokenHash,
      tenantId: request.tenantId,
      organizationId: request.organizationId,
      status: 'completed' as const,
      preparationCompletedAt: { $ne: null },
      readyEmailSentAt: null,
      deletedAt: null,
    }
    const claimedAt = new Date()
    const claimed = await this.em.nativeUpdate(OnboardingRequest, {
      ...binding,
      $or: [
        { processingStartedAt: null },
        { processingStartedAt: { $lt: new Date(claimedAt.getTime() - PROVISIONING_LEASE_STALE_MS) } },
      ],
    }, { processingStartedAt: claimedAt, updatedAt: claimedAt })
    if (!claimed) return false

    const leaseEm = this.em.fork()
    const lease = startProvisioningLeaseHeartbeat({
      renewProcessing: async (_requestId, expected, renewedAt) => {
        const renewed = await leaseEm.nativeUpdate(OnboardingRequest, {
          ...binding, processingStartedAt: expected,
        }, { processingStartedAt: renewedAt, updatedAt: renewedAt })
        return renewed > 0
      },
    }, request.id, claimedAt)
    let completed = false
    try {
      const current = await findOneWithDecryption(leaseEm, OnboardingRequest, {
        ...binding, processingStartedAt: claimedAt,
      }, { refresh: true })
      if (!current) return false
      lease.assertHeld()
      await deliver(current)
      const heldSince = await lease.release()
      if (!heldSince) throw new ProvisioningLeaseLostError()
      const sentAt = new Date()
      const marked = await this.em.nativeUpdate(OnboardingRequest, {
        ...binding, processingStartedAt: heldSince,
      }, { readyEmailSentAt: sentAt, processingStartedAt: null, updatedAt: sentAt })
      if (!marked) throw new ProvisioningLeaseLostError()
      completed = true
      request.readyEmailSentAt = sentAt
      return true
    } finally {
      const heldSince = await lease.release()
      if (!completed && heldSince) {
        await this.em.nativeUpdate(OnboardingRequest, {
          ...binding, processingStartedAt: heldSince,
        }, { processingStartedAt: null, updatedAt: new Date() })
      }
    }
  }

  async markReadyEmailSent(request: OnboardingRequest, sentAt: Date) {
    request.readyEmailSentAt = sentAt
    await this.em.flush()
  }

  async claimPreparation(requestId: string, claimedAt: Date, staleBefore: Date, binding?: { tenantId: string; organizationId: string; tokenHash: string }): Promise<boolean> {
    const claimedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      {
        id: requestId,
        ...binding,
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

  async renewPreparation(requestId: string, renewedAt: Date, binding?: { tenantId: string; organizationId: string; tokenHash: string }): Promise<boolean> {
    const renewedRows = await this.em.nativeUpdate(
      OnboardingRequest,
      {
        id: requestId,
        ...binding,
        status: 'completed',
        preparationCompletedAt: null,
        preparationStartedAt: { $ne: null },
      },
      { preparationStartedAt: renewedAt, updatedAt: new Date() },
    )
    return renewedRows > 0
  }

  async startIndexProcessing(request: OnboardingRequest) {
    const updated = await this.em.nativeUpdate(OnboardingRequest, {
      id: request.id,
      tokenHash: request.tokenHash,
      tenantId: request.tenantId,
      organizationId: request.organizationId,
      status: 'completed',
      preparationCompletedAt: null,
      preparationStartedAt: { $ne: null },
      deletedAt: null,
    }, { processingStartedAt: new Date(), updatedAt: new Date() })
    return updated > 0
  }

  async markPreparationCompleted(request: OnboardingRequest, completedAt: Date) {
    const updated = await this.em.nativeUpdate(OnboardingRequest, {
      id: request.id,
      tokenHash: request.tokenHash,
      tenantId: request.tenantId,
      organizationId: request.organizationId,
      status: 'completed',
      preparationCompletedAt: null,
      deletedAt: null,
    }, { preparationCompletedAt: completedAt, preparationStartedAt: null, processingStartedAt: null, updatedAt: new Date() })
    if (updated === 0) return
    request.processingStartedAt = null
    request.preparationCompletedAt = completedAt
    request.preparationStartedAt = null
  }
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}
