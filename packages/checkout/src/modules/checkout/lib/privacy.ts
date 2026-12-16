import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { CheckoutTransaction } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000
const DAY_MS = 86_400_000
const OPEN_STATUSES = new Set(['pending', 'processing'])
<<<<<<< HEAD
=======
const SESSION_IN_FLIGHT_STATUSES = new Set<CheckoutSessionStatus>(['submitting', 'awaiting_payment'])
const SESSION_SUBJECT_KINDS = new Set(['customers:person', 'customer_accounts:user'])
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

export type PaymentGatewayPrivacyServiceLike = {
  clearPersonalData(
    scope: PrivacyScope,
    transactionIds: readonly string[],
    options?: { dryRun?: boolean; em?: EntityManager },
  ): Promise<PrivacyRecordRef[]>
}

export type CheckoutPrivacyModuleConfigServiceLike = {
  getValue?<T = unknown>(
    moduleId: string,
    name: string,
    options?: { defaultValue?: T | null; scope?: { tenantId?: string | null } },
  ): Promise<T | null>
  getRecord?(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null },
  ): Promise<{ value: unknown } | null>
}

export type CheckoutPrivacyHandlerDeps = {
  em: EntityManager
  paymentGatewayService?: PaymentGatewayPrivacyServiceLike | null
  moduleConfigService?: CheckoutPrivacyModuleConfigServiceLike | null
}

function markScanIncomplete(opts?: PrivacyFindSubjectsOptions): void {
  if (!opts?.markScanIncomplete) {
    throw new Error('[internal] Checkout privacy scan did not complete')
  }
  opts.markScanIncomplete()
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function extractCustomerPersonId(rawCustomerData: unknown): string | null {
  const data = parseJsonRecord(rawCustomerData)
  if (!data) return null
  for (const key of ['customerId', 'customerEntityId', 'customer_id', 'personId', 'person_id']) {
    const candidate = data[key]
    if (typeof candidate === 'string' && UUID_RE.test(candidate.trim())) {
      return candidate.trim()
    }
  }
  return null
}

function parsePositiveDays(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim())
    if (Number.isFinite(num) && num > 0) return Math.floor(num)
  }
  return null
}

function computeRetainedUntilDate(createdAt: Date | string | null | undefined, retentionDays: number | null): string | null {
  if (retentionDays === null || !createdAt) return null
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt)
  if (Number.isNaN(date.getTime())) return null
  return new Date(date.getTime() + retentionDays * DAY_MS).toISOString().slice(0, 10)
}

function resolveBlockerRetainedUntil(dates: Array<string | null>): string | null {
  if (dates.length === 0 || dates.some((value) => value === null)) return null
  return dates
    .filter((value): value is string => value !== null)
    .sort((a, b) => b.localeCompare(a))[0] ?? null
}

function groupRetainedEntries(
  dates: Array<string | null>,
  subject?: PrivacySubject,
): PrivacyRetainedEntry[] {
  if (dates.length === 0) return []
  const counts = new Map<string, { retainedUntil: string | null; count: number }>()
  for (const retainedUntil of dates) {
    const key = retainedUntil ?? '__null__'
    const current = counts.get(key)
    if (current) {
      current.count += 1
    } else {
      counts.set(key, { retainedUntil, count: 1 })
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => (a.retainedUntil ?? '').localeCompare(b.retainedUntil ?? ''))
    .map((entry) => ({
      table: 'checkout_transactions',
      count: entry.count,
      reason: 'legal_retention' as const,
      retainedUntil: entry.retainedUntil,
      ...(subject ? { subject, requiresRootRef: subject } : {}),
      disposition: 'retained_personal_data' as const,
    }))
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    filesToDelete: [],
    deletedRefs: [],
    anonymizedRefs: [],
    blockers: [],
    tableBreakdown: [],
  }
}

export function createCheckoutPrivacyHandler(deps: CheckoutPrivacyHandlerDeps): PrivacyHandler {
  const { em, paymentGatewayService, moduleConfigService } = deps

  const resolveRetentionDays = async (scope: PrivacyScope): Promise<number | null> => {
    if (!moduleConfigService || !scope.tenantId) return null
    const readKey = async (name: string): Promise<unknown> => {
      if (typeof moduleConfigService.getValue === 'function') {
        return moduleConfigService.getValue('checkout', name, {
          scope: { tenantId: scope.tenantId },
        })
      }
      if (typeof moduleConfigService.getRecord === 'function') {
        const rec = await moduleConfigService.getRecord('checkout', name, {
          tenantId: scope.tenantId,
        })
        return rec?.value ?? null
      }
      return null
    }
    const primary = parsePositiveDays(await readKey('retention.completedPaymentsDays'))
    if (primary !== null) return primary
    return parsePositiveDays(await readKey('checkout.retention.completedPaymentsDays'))
  }

  const scanMatchingTransactions = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    lookup: PrivacyLookup,
    subject?: PrivacySubject,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<CheckoutTransaction[]> => {
    if (!scope.tenantId) return []
    const emails = new Set(getLookupValuesByKind(lookup, 'email'))
    const personIds = new Set(getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)))
    if (subject?.kind === 'customers:person' && UUID_RE.test(subject.id)) {
      personIds.add(subject.id)
    }
    if (emails.size === 0 && personIds.size === 0) return []

    const base = scopeWhere(scope)
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

    const matched: CheckoutTransaction[] = []
    let lastId: string | null = null

    for (;;) {
      if (Date.now() >= deadline) {
        markScanIncomplete(opts)
        break
      }
      const batch: CheckoutTransaction[] = await findWithDecryption(
        targetEm,
        CheckoutTransaction,
        {
          ...base,
          ...(lastId ? { id: { $gt: lastId } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break

      for (const tx of batch) {
        lastId = tx.id
        let isMatch = false

        if (emails.size > 0 && tx.email !== null && tx.email !== undefined) {
          if (looksLikeEncryptedPayload(tx.email)) {
            markScanIncomplete(opts)
          } else {
            const normalized = typeof tx.email === 'string' ? tx.email.trim().toLowerCase() : ''
            if (normalized && emails.has(normalized)) {
              isMatch = true
            }
          }
        }

        if (!isMatch && personIds.size > 0 && tx.customerData !== null && tx.customerData !== undefined) {
          if (typeof tx.customerData === 'string' && looksLikeEncryptedPayload(tx.customerData)) {
            markScanIncomplete(opts)
          } else {
            const linkedPersonId = extractCustomerPersonId(tx.customerData)
            if (linkedPersonId && personIds.has(linkedPersonId)) {
              isMatch = true
            }
          }
        }

        if (isMatch) {
          matched.push(tx)
        }
      }

      if (batch.length < SCAN_BATCH_SIZE) break
    }

    return matched
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      const transactions = await scanMatchingTransactions(em, scope, lookup, undefined, opts)
      const found = new Map<string, PrivacySubject>()
      for (const tx of transactions) {
        if (looksLikeEncryptedPayload(tx.customerData)) {
          markScanIncomplete(opts)
          continue
        }
        const personId = extractCustomerPersonId(tx.customerData)
        if (personId) {
          found.set(personId, { kind: 'customers:person', id: personId })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (request.subject && request.subject.kind !== 'customers:person') {
        return { sections: [], files: 0 }
      }
      const transactions = await scanMatchingTransactions(em, request.scope, request.lookup, request.subject)
      return {
        sections: transactions.length > 0 ? [{ key: 'checkout_transactions', records: transactions.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (request.subject && request.subject.kind !== 'customers:person') {
        return { sections: [] }
      }
      const transactions = await scanMatchingTransactions(em, request.scope, request.lookup, request.subject)
      if (transactions.length === 0) return { sections: [] }
      return {
        sections: [
          {
            key: 'checkout_transactions',
            records: transactions.map((tx) => ({
              id: tx.id,
              linkId: tx.linkId,
              status: tx.status,
              paymentStatus: tx.paymentStatus ?? null,
              amount: tx.amount,
              currencyCode: tx.currencyCode,
              email: tx.email ?? null,
              firstName: tx.firstName ?? null,
              lastName: tx.lastName ?? null,
              phone: tx.phone ?? null,
              customerData: parseJsonRecord(tx.customerData),
              acceptedLegalConsents: parseJsonRecord(tx.acceptedLegalConsents),
              ipAddress: tx.ipAddress ?? null,
              userAgent: tx.userAgent ?? null,
              gatewayTransactionId: tx.gatewayTransactionId ?? null,
              createdAt: toIso(tx.createdAt),
              updatedAt: toIso(tx.updatedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (request.subject && request.subject.kind !== 'customers:person') {
          return emptyEraseResult()
        }

        const transactions = await scanMatchingTransactions(ownerEm, request.scope, request.lookup, request.subject)
        if (transactions.length === 0) {
          return emptyEraseResult()
        }

        const openTxs = transactions.filter((tx) => OPEN_STATUSES.has(tx.status))
        if (openTxs.length > 0) {
          const blocker: PrivacyEraseBlocker = {
            table: 'checkout_transactions',
            count: openTxs.length,
            reason: 'open_case',
            ...(request.subject ? { subject: request.subject } : {}),
            retainedUntil: null,
            canFallbackAnonymize: false,
          }
          return {
            deleted: 0,
            anonymized: 0,
            retained: [],
            touched: [],
            filesToDelete: [],
            deletedRefs: [],
            anonymizedRefs: [],
            blockers: [blocker],
            tableBreakdown: [
              {
                table: 'checkout_transactions',
                action: 'blocked',
                count: openTxs.length,
                reason: 'open_case',
              },
            ],
          }
        }

        const mode = resolveEffectiveEraseMode(opts, 'anonymize')
        const fallbackToAnonymize = opts.fallbackToAnonymize === true
        const completedTxs = transactions.filter((tx) => tx.status === 'completed')
        const terminalNonCompletedTxs = transactions.filter((tx) => tx.status !== 'completed')
        const retentionDays = completedTxs.length > 0 ? await resolveRetentionDays(request.scope) : null
        const completedDates = completedTxs.map((tx) => computeRetainedUntilDate(tx.createdAt, retentionDays))

        if (mode === 'hard_delete' && !fallbackToAnonymize && completedTxs.length > 0) {
          const blocker: PrivacyEraseBlocker = {
            table: 'checkout_transactions',
            count: completedTxs.length,
            reason: 'legal_retention',
            ...(request.subject ? { subject: request.subject, requiresRootRef: request.subject } : {}),
            retainedUntil: resolveBlockerRetainedUntil(completedDates),
            canFallbackAnonymize: true,
          }
          return {
            deleted: 0,
            anonymized: 0,
            retained: [],
            touched: [],
            filesToDelete: [],
            deletedRefs: [],
            anonymizedRefs: [],
            blockers: [blocker],
            tableBreakdown: [
              {
                table: 'checkout_transactions',
                action: 'blocked',
                count: completedTxs.length,
                reason: 'legal_retention',
              },
            ],
          }
        }

        const deleteNonCompleted = mode === 'hard_delete'
        const retained = groupRetainedEntries(completedDates, request.subject)

        const completedRefs: PrivacyRecordRef[] = completedTxs.map((tx) => ({
          entityType: 'checkout:checkout_transaction',
          recordId: tx.id,
          organizationId: tx.organizationId ?? null,
        }))
        const terminalRefs: PrivacyRecordRef[] = terminalNonCompletedTxs.map((tx) => ({
          entityType: 'checkout:checkout_transaction',
          recordId: tx.id,
          organizationId: tx.organizationId ?? null,
        }))

        const deletedRefs = deleteNonCompleted ? terminalRefs : []
        const anonymizedRefs = deleteNonCompleted ? [] : terminalRefs
        const deletedCount = deletedRefs.length
        const anonymizedCount = anonymizedRefs.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(completedTxs.length > 0
            ? [{ table: 'checkout_transactions', action: 'retain' as const, count: completedTxs.length, reason: 'legal_retention' as const }]
            : []),
          ...(terminalNonCompletedTxs.length > 0
            ? [
                {
                  table: 'checkout_transactions',
                  action: (deleteNonCompleted ? 'delete' : 'anonymize') as 'delete' | 'anonymize',
                  count: terminalNonCompletedTxs.length,
                },
              ]
            : []),
        ]

        const gatewayTxIds = Array.from(
          new Set(
            transactions
              .map((tx) => tx.gatewayTransactionId)
              .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
          ),
        )

        if (opts.dryRun) {
          const dryRunGatewayRefs =
            paymentGatewayService && gatewayTxIds.length > 0
              ? await paymentGatewayService.clearPersonalData(request.scope, gatewayTxIds, {
                  dryRun: true,
                  em: ownerEm,
                })
              : []
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched: [...completedRefs, ...terminalRefs, ...dryRunGatewayRefs],
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const base = scopeWhere(request.scope)
        const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
        let gatewayTouchedRefs: PrivacyRecordRef[] = []

        const mutate = async (txEm: EntityManager) => {
          const completedIds = completedTxs.map((tx) => tx.id)
          const terminalIds = terminalNonCompletedTxs.map((tx) => tx.id)
          const managedCompleted = completedIds.length === 0 ? [] : await findWithDecryption(
            txEm,
            CheckoutTransaction,
            { ...base, id: { $in: completedIds } },
            undefined,
            decryptScope,
          )
          const managedTerminal = deleteNonCompleted || terminalIds.length === 0 ? [] : await findWithDecryption(
            txEm,
            CheckoutTransaction,
            { ...base, id: { $in: terminalIds } },
            undefined,
            decryptScope,
          )

          for (const tx of managedCompleted) {
            tx.email = null
            tx.phone = null
            tx.customerData = null
            tx.ipAddress = null
            tx.userAgent = null
          }

          for (const tx of managedTerminal) {
            tx.firstName = null
            tx.lastName = null
            tx.email = null
            tx.phone = null
            tx.customerData = null
            tx.acceptedLegalConsents = null
            tx.ipAddress = null
            tx.userAgent = null
          }

          if (deleteNonCompleted && terminalIds.length > 0) {
            await txEm.nativeDelete(CheckoutTransaction, { ...base, id: { $in: terminalIds } })
          }

          if (paymentGatewayService && gatewayTxIds.length > 0) {
            gatewayTouchedRefs = await paymentGatewayService.clearPersonalData(request.scope, gatewayTxIds, {
              dryRun: false,
              em: txEm,
            })
          }

          await txEm.flush()
        }

        if (ownerTx) await mutate(ownerTx)
        else await em.fork().transactional(mutate)

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
          touched: [...completedRefs, ...terminalRefs, ...gatewayTouchedRefs],
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },

    async pruneExpired(
      scope: PrivacyScope,
      olderThan: Date,
      opts: { dryRun: boolean; limit: number },
    ): Promise<{ deleted: number; anonymized: number; done: boolean }> {
      if (!scope.tenantId || opts.limit <= 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }
      const base = scopeWhere(scope)
      const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }

      const candidates = await findWithDecryption(
        em,
        CheckoutTransaction,
        {
          ...base,
          status: 'completed',
          createdAt: { $lt: olderThan },
          $or: [
            { firstName: { $ne: null } },
            { lastName: { $ne: null } },
            { email: { $ne: null } },
            { phone: { $ne: null } },
            { customerData: { $ne: null } },
            { ipAddress: { $ne: null } },
            { userAgent: { $ne: null } },
          ],
        },
        { orderBy: { id: 'asc' }, limit: opts.limit + 1 },
        decryptScope,
      )

      const done = candidates.length <= opts.limit
      const batch = candidates.slice(0, opts.limit)
      if (batch.length === 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }

      if (opts.dryRun) {
        return { deleted: 0, anonymized: batch.length, done }
      }

      const txIds = batch.map((tx) => tx.id)
      const gatewayTxIds = Array.from(
        new Set(
          batch
            .map((tx) => tx.gatewayTransactionId)
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        ),
      )

      await em.fork().transactional(async (txEm) => {
        const managed = await findWithDecryption(
          txEm,
          CheckoutTransaction,
          { ...base, id: { $in: txIds } },
          undefined,
          decryptScope,
        )
        for (const tx of managed) {
          tx.firstName = null
          tx.lastName = null
          tx.email = null
          tx.phone = null
          tx.customerData = null
          tx.ipAddress = null
          tx.userAgent = null
        }

        if (paymentGatewayService && gatewayTxIds.length > 0) {
          await paymentGatewayService.clearPersonalData(scope, gatewayTxIds, {
            dryRun: false,
            em: txEm,
          })
        }

        await txEm.flush()
      })

      return { deleted: 0, anonymized: batch.length, done }
    },
  }
}
<<<<<<< HEAD
=======

export type CheckoutSessionPrivacyHandlerDeps = {
  em: EntityManager
}

function toSessionRef(session: CheckoutSession): PrivacyRecordRef {
  return {
    entityType: 'checkout:checkout_session',
    recordId: session.id,
    organizationId: session.organizationId ?? null,
  }
}

export function createCheckoutSessionPrivacyHandler(deps: CheckoutSessionPrivacyHandlerDeps): PrivacyHandler {
  const { em } = deps

  const scanMatchingSessions = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    lookup: PrivacyLookup,
    subject?: PrivacySubject,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<CheckoutSession[]> => {
    if (!scope.tenantId) return []
    const emails = new Set(getLookupValuesByKind(lookup, 'email'))
    const personIds = new Set(getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)))
    const portalUserIds = new Set(getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id)))
    if (subject?.kind === 'customers:person' && UUID_RE.test(subject.id)) {
      personIds.add(subject.id)
    }
    if (subject?.kind === 'customer_accounts:user' && UUID_RE.test(subject.id)) {
      portalUserIds.add(subject.id)
    }
    if (emails.size === 0 && personIds.size === 0 && portalUserIds.size === 0) return []

    const base = scopeWhere(scope)
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

    const matched: CheckoutSession[] = []
    let lastId: string | null = null

    for (;;) {
      if (Date.now() >= deadline) {
        markScanIncomplete(opts)
        break
      }
      const batch: CheckoutSession[] = await findWithDecryption(
        targetEm,
        CheckoutSession,
        {
          ...base,
          ...(lastId ? { id: { $gt: lastId } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break

      for (const session of batch) {
        lastId = session.id
        if (session.customerId && personIds.has(session.customerId)) {
          matched.push(session)
          continue
        }
        if (session.customerUserId && portalUserIds.has(session.customerUserId)) {
          matched.push(session)
          continue
        }
        if (emails.size === 0 || session.email === null || session.email === undefined) continue
        if (looksLikeEncryptedPayload(session.email)) {
          markScanIncomplete(opts)
          continue
        }
        const normalized = session.email.trim().toLowerCase()
        if (normalized && emails.has(normalized)) matched.push(session)
      }

      if (batch.length < SCAN_BATCH_SIZE) break
    }

    return matched
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      const sessions = await scanMatchingSessions(em, scope, lookup, undefined, opts)
      const found = new Map<string, PrivacySubject>()
      for (const session of sessions) {
        if (session.customerId && UUID_RE.test(session.customerId)) {
          found.set(`customers:person:${session.customerId}`, { kind: 'customers:person', id: session.customerId })
        }
        if (session.customerUserId && UUID_RE.test(session.customerUserId)) {
          found.set(`customer_accounts:user:${session.customerUserId}`, {
            kind: 'customer_accounts:user',
            id: session.customerUserId,
          })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (request.subject && !SESSION_SUBJECT_KINDS.has(request.subject.kind)) {
        return { sections: [], files: 0 }
      }
      const sessions = await scanMatchingSessions(em, request.scope, request.lookup, request.subject)
      return {
        sections: sessions.length > 0 ? [{ key: 'checkout_sessions', records: sessions.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (request.subject && !SESSION_SUBJECT_KINDS.has(request.subject.kind)) {
        return { sections: [] }
      }
      const sessions = await scanMatchingSessions(em, request.scope, request.lookup, request.subject)
      if (sessions.length === 0) return { sections: [] }
      return {
        sections: [
          {
            key: 'checkout_sessions',
            records: sessions.map((session) => ({
              id: session.id,
              cartId: session.cartId,
              storeId: session.storeId ?? null,
              linkId: session.linkId ?? null,
              channel: session.channel,
              status: session.status,
              step: session.step,
              currencyCode: session.currencyCode,
              locale: session.locale,
              email: session.email ?? null,
              phone: session.phone ?? null,
              customerId: session.customerId ?? null,
              customerUserId: session.customerUserId ?? null,
              shippingAddress: parseJsonRecord(session.shippingAddress),
              billingAddress: parseJsonRecord(session.billingAddress),
              billingSameAsShipping: session.billingSameAsShipping,
              consentFlags: parseJsonRecord(session.consentFlags),
              termsAcceptedAt: toIso(session.termsAcceptedAt),
              completedAt: toIso(session.completedAt),
              expiresAt: toIso(session.expiresAt),
              createdAt: toIso(session.createdAt),
              updatedAt: toIso(session.updatedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (request.subject && !SESSION_SUBJECT_KINDS.has(request.subject.kind)) {
          return emptyEraseResult()
        }

        const sessions = await scanMatchingSessions(ownerEm, request.scope, request.lookup, request.subject)
        if (sessions.length === 0) return emptyEraseResult()

        const inFlight = sessions.filter((session) => SESSION_IN_FLIGHT_STATUSES.has(session.status))
        if (inFlight.length > 0) {
          const blocker: PrivacyEraseBlocker = {
            table: 'checkout_sessions',
            count: inFlight.length,
            reason: 'open_case',
            ...(request.subject ? { subject: request.subject } : {}),
            retainedUntil: null,
            canFallbackAnonymize: false,
          }
          return {
            ...emptyEraseResult(),
            blockers: [blocker],
            tableBreakdown: [{ table: 'checkout_sessions', action: 'blocked', count: inFlight.length, reason: 'open_case' }],
          }
        }

        const refs = sessions.map(toSessionRef)
        const result: PrivacyEraseResult = {
          ...emptyEraseResult(),
          anonymized: refs.length,
          touched: refs,
          anonymizedRefs: refs,
          tableBreakdown: [{ table: 'checkout_sessions', action: 'anonymize', count: refs.length }],
        }
        if (opts.dryRun) return result

        const base = scopeWhere(request.scope)
        const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
        const sessionIds = sessions.map((session) => session.id)
        const mutate = async (txEm: EntityManager): Promise<PrivacyEraseResult> => {
          const managed = await findWithDecryption(
            txEm,
            CheckoutSession,
            { ...base, id: { $in: sessionIds } },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } },
            decryptScope,
          )
          const newlyInFlight = managed.filter((session) => SESSION_IN_FLIGHT_STATUSES.has(session.status))
          if (newlyInFlight.length > 0) {
            return {
              ...emptyEraseResult(),
              blockers: [{
                table: 'checkout_sessions',
                count: newlyInFlight.length,
                reason: 'open_case',
                ...(request.subject ? { subject: request.subject } : {}),
                retainedUntil: null,
                canFallbackAnonymize: false,
              }],
              tableBreakdown: [{ table: 'checkout_sessions', action: 'blocked', count: newlyInFlight.length, reason: 'open_case' }],
            }
          }
          for (const session of managed) {
            session.email = null
            session.phone = null
            session.shippingAddress = null
            session.billingAddress = null
            session.customerId = null
            session.customerUserId = null
            session.consentFlags = null
            session.termsAcceptedAt = null
          }
          await txEm.flush()
          const anonymizedRefs = managed.map(toSessionRef)
          return {
            ...emptyEraseResult(),
            anonymized: anonymizedRefs.length,
            touched: anonymizedRefs,
            anonymizedRefs,
            tableBreakdown: anonymizedRefs.length > 0
              ? [{ table: 'checkout_sessions', action: 'anonymize', count: anonymizedRefs.length }]
              : [],
          }
        }

        return ownerTx ? mutate(ownerTx) : em.fork().transactional(mutate)
      }

      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },
  }
}
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
