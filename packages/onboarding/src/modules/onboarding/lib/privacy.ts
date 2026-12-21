import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { lookupHashCandidates, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { OnboardingExistingAccountNotice, OnboardingRequest } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [],
  }
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

async function findMatchingOnboardingRequests(
  em: EntityManager,
  scope: PrivacyScope,
  params: { userIds?: string[]; emails?: string[] },
  opts?: PrivacyFindSubjectsOptions,
): Promise<OnboardingRequest[]> {
  if (!scope.tenantId) return []
  const userIds = (params.userIds ?? []).filter((id) => UUID_RE.test(id))
  const emails = (params.emails ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0)
  if (userIds.length === 0 && emails.length === 0) return []

  const matched = new Map<string, OnboardingRequest>()
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }

  if (userIds.length > 0) {
    const byUser = await findWithDecryption(
      em,
      OnboardingRequest,
      {
        ...scopeWhere(scope),
        userId: { $in: userIds },
      } as FilterQuery<OnboardingRequest>,
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    )
    for (const row of byUser) {
      matched.set(row.id, row)
    }
  }

  if (emails.length > 0) {
    const markIncomplete = opts?.markScanIncomplete ?? (() => {
      throw new Error('[internal] Onboarding privacy scan did not complete')
    })
    const emailSet = new Set(emails)
    const hashCandidates = Array.from(new Set(emails.flatMap((email) => lookupHashCandidates(email))))
    const where: Record<string, unknown> = {
      tenantId: scope.tenantId,
      $and: [
        ...(scope.organizationId
          ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
          : []),
        {
          $or: [
            { email: { $in: emails } },
            ...(hashCandidates.length > 0 ? [{ emailHash: { $in: hashCandidates } }] : []),
          ],
        },
      ],
    }
    const byEmail = await findWithDecryption(
      em,
      OnboardingRequest,
      where as FilterQuery<OnboardingRequest>,
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    )
    for (const row of byEmail) {
      if (looksLikeEncryptedPayload(row.email)) {
        markIncomplete()
        continue
      }
      const decryptedEmail = typeof row.email === 'string' ? row.email.trim().toLowerCase() : ''
      if (decryptedEmail && emailSet.has(decryptedEmail)) {
        matched.set(row.id, row)
      }
    }

    const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
    let lastId: string | null = null
    for (;;) {
      if (Date.now() >= deadline) {
        markIncomplete()
        break
      }
      const batch: OnboardingRequest[] = await findWithDecryption(
        em,
        OnboardingRequest,
        {
          ...scopeWhere(scope),
          emailHash: null,
          ...(lastId ? { id: { $gt: lastId } } : {}),
        } as FilterQuery<OnboardingRequest>,
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break
      for (const row of batch) {
        lastId = row.id
        if (looksLikeEncryptedPayload(row.email)) {
          markIncomplete()
          continue
        }
        const decryptedEmail = typeof row.email === 'string' ? row.email.trim().toLowerCase() : ''
        if (decryptedEmail && emailSet.has(decryptedEmail)) {
          matched.set(row.id, row)
        }
      }
      if (batch.length < SCAN_BATCH_SIZE) break
    }
  }

  return Array.from(matched.values())
}

function extractRequestTargets(request: PrivacyRequest): { userIds: string[]; emails: string[] } | null {
  if (!request.scope.tenantId) return null
  if (request.subject && request.subject.kind !== 'auth:user') return null

  const userIds: string[] = []
  if (request.subject?.kind === 'auth:user' && UUID_RE.test(request.subject.id)) {
    userIds.push(request.subject.id)
  }
  const emails = getLookupValuesByKind(request.lookup, 'email')
  if (userIds.length === 0 && emails.length === 0) return null
  return { userIds, emails }
}

export async function deleteOnboardingRequestsForUser(
  em: EntityManager,
  scope: PrivacyScope,
  userId: string,
  opts?: { dryRun?: boolean; emails?: string[] },
): Promise<PrivacyEraseResult> {
  if (!scope.tenantId) return emptyEraseResult()
  const userIds = userId && UUID_RE.test(userId) ? [userId] : []
  const emails = opts?.emails ?? []
  if (userIds.length === 0 && emails.length === 0) {
    return emptyEraseResult()
  }

  const rows = await findMatchingOnboardingRequests(em, scope, { userIds, emails })
  const normalizedEmails = emails
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0)
  const noticeHashCandidates = normalizedEmails.length > 0
    ? Array.from(new Set(normalizedEmails.flatMap((email) => lookupHashCandidates(email))))
    : []
  const noticeRows = noticeHashCandidates.length > 0
    ? await findWithDecryption(
        em,
        OnboardingExistingAccountNotice,
        { emailHash: { $in: noticeHashCandidates } } as FilterQuery<OnboardingExistingAccountNotice>,
        { orderBy: { createdAt: 'asc', id: 'asc' } },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      )
    : []

  if (rows.length === 0 && noticeRows.length === 0) {
    return emptyEraseResult()
  }

  const deletedRefs: PrivacyRecordRef[] = [
    ...rows.map((row) => ({
      entityType: 'onboarding:onboarding_request',
      recordId: row.id,
      organizationId: row.organizationId ?? null,
    })),
    ...noticeRows.map((row) => ({
      entityType: 'onboarding:onboarding_existing_account_notice',
      recordId: row.id,
      organizationId: null,
    })),
  ]

  if (!opts?.dryRun) {
    if (rows.length > 0) {
      await em.nativeDelete(OnboardingRequest, {
        id: { $in: rows.map((row) => row.id) },
        tenantId: scope.tenantId,
      })
    }
    if (noticeRows.length > 0) {
      await em.nativeDelete(OnboardingExistingAccountNotice, {
        id: { $in: noticeRows.map((row) => row.id) },
      })
    }
  }

  const tableBreakdown: PrivacyEraseResult['tableBreakdown'] = []
  if (rows.length > 0) {
    tableBreakdown.push({ table: 'onboarding_requests', action: 'delete', count: rows.length })
  }
  if (noticeRows.length > 0) {
    tableBreakdown.push({
      table: 'onboarding_existing_account_notices',
      action: 'delete',
      count: noticeRows.length,
    })
  }

  return {
    deleted: rows.length + noticeRows.length,
    anonymized: 0,
    retained: [],
    touched: deletedRefs,
    deletedRefs,
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown,
  }
}

export function createOnboardingPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const emails = getLookupValuesByKind(lookup, 'email')
      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (emails.length === 0 && userIds.length === 0) return []

      const rows = await findMatchingOnboardingRequests(em, scope, { userIds, emails }, opts)
      const found = new Map<string, PrivacySubject>()
      for (const row of rows) {
        if (row.userId && UUID_RE.test(row.userId)) {
          found.set(row.userId, { kind: 'auth:user', id: row.userId })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const targets = extractRequestTargets(request)
      if (!targets) return { sections: [], files: 0 }
      const rows = await findMatchingOnboardingRequests(em, request.scope, targets)
      return {
        sections: rows.length > 0 ? [{ key: 'onboarding_requests', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const targets = extractRequestTargets(request)
      if (!targets) return { sections: [] }
      const rows = await findMatchingOnboardingRequests(em, request.scope, targets)
      if (rows.length === 0) return { sections: [] }

      return {
        sections: [
          {
            key: 'onboarding_requests',
            records: rows.map((row) => ({
              id: row.id,
              email: row.email,
              status: row.status,
              firstName: row.firstName,
              lastName: row.lastName,
              organizationName: row.organizationName,
              locale: row.locale ?? null,
              termsAccepted: row.termsAccepted,
              marketingConsent: row.marketingConsent ?? null,
              tenantId: row.tenantId ?? null,
              organizationId: row.organizationId ?? null,
              userId: row.userId ?? null,
              expiresAt: toIso(row.expiresAt),
              completedAt: toIso(row.completedAt),
              lastEmailSentAt: toIso(row.lastEmailSentAt),
              createdAt: toIso(row.createdAt),
              updatedAt: toIso(row.updatedAt),
              deletedAt: toIso(row.deletedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const targets = extractRequestTargets(request)
      if (!targets) return emptyEraseResult()
      const primaryUserId = targets.userIds[0] ?? ''
      const run = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> =>
        deleteOnboardingRequestsForUser(ownerTx ?? em, request.scope, primaryUserId, {
          dryRun: opts.dryRun,
          emails: targets.emails,
        })
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', run) : run()
    },
  }
}
