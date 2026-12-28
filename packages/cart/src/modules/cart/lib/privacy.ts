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
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  Cart,
  CartIdempotencyKey,
  CartLine,
  CartMergeLog,
  CartPromotionApplication,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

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

export function createCartPrivacyHandler(em: EntityManager): PrivacyHandler {
  const findMatchingCarts = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    lookup: PrivacyLookup,
    subject?: PrivacySubject,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<Cart[]> => {
    if (!scope.tenantId) return []

    const personIds = new Set(getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)))
    const portalUserIds = new Set(getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id)))
    const emails = new Set(getLookupValuesByKind(lookup, 'email'))

    if (subject?.kind === 'customers:person' && UUID_RE.test(subject.id)) {
      personIds.add(subject.id)
    }
    if (subject?.kind === 'customer_accounts:user' && UUID_RE.test(subject.id)) {
      portalUserIds.add(subject.id)
    }

    if (personIds.size === 0 && portalUserIds.size === 0 && emails.size === 0) {
      return []
    }

    const base = scopeWhere(scope)
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const matched = new Map<string, Cart>()

    const directClauses: Array<Record<string, unknown>> = []
    if (personIds.size > 0) {
      directClauses.push({ customerId: { $in: Array.from(personIds) } })
    }
    if (portalUserIds.size > 0) {
      directClauses.push({ customerUserId: { $in: Array.from(portalUserIds) } })
    }

    if (directClauses.length > 0) {
      const directFilter = directClauses.length === 1 ? directClauses[0] : { $or: directClauses }
      const directCarts = await findWithDecryption(
        targetEm,
        Cart,
        { ...base, ...directFilter },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      )
      for (const cart of directCarts) {
        matched.set(cart.id, cart)
      }
    }

    // Decrypting scan for email lookup (email has no blind index)
    if (emails.size > 0) {
      const markIncomplete = opts?.markScanIncomplete ?? (() => {
        throw new Error('[internal] Cart privacy scan did not complete')
      })
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
      let lastId: string | null = null
      for (;;) {
        if (Date.now() >= deadline) {
          markIncomplete()
          break
        }
        const batch: Cart[] = await findWithDecryption(
          targetEm,
          Cart,
          {
            ...base,
            email: { $ne: null },
            ...(lastId ? { id: { $gt: lastId } } : {}),
          },
          { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
          decryptScope,
        )
        if (batch.length === 0) break
        for (const cart of batch) {
          lastId = cart.id
          if (cart.email === null || cart.email === undefined) continue
          if (looksLikeEncryptedPayload(cart.email)) {
            markIncomplete()
            continue
          }
          const normalized = typeof cart.email === 'string' ? cart.email.trim().toLowerCase() : ''
          if (normalized && emails.has(normalized)) {
            matched.set(cart.id, cart)
          }
        }
        if (batch.length < SCAN_BATCH_SIZE) break
      }
    }

    return Array.from(matched.values())
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      const carts = await findMatchingCarts(em, scope, lookup, undefined, opts)
      const found = new Map<string, PrivacySubject>()
      for (const cart of carts) {
        if (cart.customerId && UUID_RE.test(cart.customerId)) {
          found.set(`customers:person:${cart.customerId}`, { kind: 'customers:person', id: cart.customerId })
        }
        if (cart.customerUserId && UUID_RE.test(cart.customerUserId)) {
          found.set(`customer_accounts:user:${cart.customerUserId}`, {
            kind: 'customer_accounts:user',
            id: cart.customerUserId,
          })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (
        request.subject &&
        request.subject.kind !== 'customers:person' &&
        request.subject.kind !== 'customer_accounts:user'
      ) {
        return { sections: [], files: 0 }
      }
      const carts = await findMatchingCarts(em, request.scope, request.lookup, request.subject)
      if (carts.length === 0) return { sections: [], files: 0 }

      const base = scopeWhere(request.scope)
      const cartIds = carts.map((cart) => cart.id)
      const [lines, promotionApplications, mergeLogs, idempotencyKeys] = await Promise.all([
        em.count(CartLine, { ...base, cartId: { $in: cartIds } }),
        em.count(CartPromotionApplication, { ...base, cartId: { $in: cartIds } }),
        em.count(CartMergeLog, {
          ...base,
          $or: [
            { sourceCartId: { $in: cartIds } },
            { targetCartId: { $in: cartIds } },
            { proposalCartId: { $in: cartIds } },
          ],
        }),
        em.count(CartIdempotencyKey, { ...base, cartId: { $in: cartIds } }),
      ])

      return {
        sections: [
          { key: 'carts', records: carts.length },
          ...(lines > 0 ? [{ key: 'cart_lines', records: lines }] : []),
          ...(promotionApplications > 0
            ? [{ key: 'cart_promotion_applications', records: promotionApplications }]
            : []),
          ...(mergeLogs > 0 ? [{ key: 'cart_merge_logs', records: mergeLogs }] : []),
          ...(idempotencyKeys > 0 ? [{ key: 'cart_idempotency_keys', records: idempotencyKeys }] : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (
        request.subject &&
        request.subject.kind !== 'customers:person' &&
        request.subject.kind !== 'customer_accounts:user'
      ) {
        return { sections: [] }
      }
      const carts = await findMatchingCarts(em, request.scope, request.lookup, request.subject)
      if (carts.length === 0) return { sections: [] }

      const base = scopeWhere(request.scope)
      const cartIds = carts.map((cart) => cart.id)
      const [lines, promotionApplications, mergeLogs, idempotencyKeys] = await Promise.all([
        em.find(CartLine, { ...base, cartId: { $in: cartIds } }),
        em.find(CartPromotionApplication, { ...base, cartId: { $in: cartIds } }),
        em.find(CartMergeLog, {
          ...base,
          $or: [
            { sourceCartId: { $in: cartIds } },
            { targetCartId: { $in: cartIds } },
            { proposalCartId: { $in: cartIds } },
          ],
        }),
        em.find(CartIdempotencyKey, { ...base, cartId: { $in: cartIds } }),
      ])

      const sections: PrivacyExportResult['sections'] = [
        {
          key: 'carts',
          records: carts.map((cart) => ({
            id: cart.id,
            channel: cart.channel,
            kind: cart.kind,
            status: cart.status,
            currencyCode: cart.currencyCode,
            locale: cart.locale,
            customerId: cart.customerId ?? null,
            customerIds: cart.customerIds ?? null,
            customerUserId: cart.customerUserId ?? null,
            email: cart.email ?? null,
            note: cart.note ?? null,
            metadata: cart.metadata ?? null,
            totals: cart.totals,
            lastActivityAt: toIso(cart.lastActivityAt),
            expiresAt: toIso(cart.expiresAt),
            createdAt: toIso(cart.createdAt),
            updatedAt: toIso(cart.updatedAt),
          })),
        },
      ]

      if (lines.length > 0) {
        sections.push({
          key: 'cart_lines',
          records: lines.map((line) => ({
            id: line.id,
            cartId: line.cartId,
            lineNumber: line.lineNumber,
            productId: line.productId,
            sku: line.sku ?? null,
            name: line.name,
            quantity: line.quantity,
            unitPriceNet: line.unitPriceNet ?? null,
            unitPriceGross: line.unitPriceGross ?? null,
            configuration: line.configuration ?? null,
            metadata: line.metadata ?? null,
            createdAt: toIso(line.createdAt),
            deletedAt: toIso(line.deletedAt),
          })),
        })
      }

      if (promotionApplications.length > 0) {
        sections.push({
          key: 'cart_promotion_applications',
          records: promotionApplications.map((app) => ({
            id: app.id,
            cartId: app.cartId,
            promotionId: app.promotionId,
            code: app.code ?? null,
            scope: app.scope,
            amountNet: app.amountNet ?? null,
            amountGross: app.amountGross ?? null,
            appliedAt: toIso(app.appliedAt),
          })),
        })
      }

      if (mergeLogs.length > 0) {
        sections.push({
          key: 'cart_merge_logs',
          records: mergeLogs.map((log) => ({
            id: log.id,
            sourceCartId: log.sourceCartId,
            targetCartId: log.targetCartId,
            proposalCartId: log.proposalCartId ?? null,
            strategy: log.strategy,
            sourceSnapshot: log.sourceSnapshot,
            outcome: log.outcome,
            createdAt: toIso(log.createdAt),
          })),
        })
      }

      if (idempotencyKeys.length > 0) {
        sections.push({
          key: 'cart_idempotency_keys',
          records: idempotencyKeys.map((entry) => ({
            id: entry.id,
            cartId: entry.cartId,
            key: entry.key,
            responseStatus: entry.responseStatus,
            createdAt: toIso(entry.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (
          request.subject &&
          request.subject.kind !== 'customers:person' &&
          request.subject.kind !== 'customer_accounts:user'
        ) {
          return emptyEraseResult()
        }

        const carts = await findMatchingCarts(ownerEm, request.scope, request.lookup, request.subject)
        if (carts.length === 0) return emptyEraseResult()

        const lockedCarts = carts.filter((cart) => cart.status === 'locked')
        if (lockedCarts.length > 0) {
          const blocker: PrivacyEraseBlocker = {
            table: 'carts',
            count: lockedCarts.length,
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
                table: 'carts',
                action: 'blocked',
                count: lockedCarts.length,
                reason: 'open_case',
              },
            ],
          }
        }

        const base = scopeWhere(request.scope)
        const cartIds = carts.map((cart) => cart.id)
        const cartIdSet = new Set(cartIds)

        const [lines, promotionApplications, idempotencyKeys, mergeLogs, externalProposals] = await Promise.all([
          ownerEm.find(CartLine, { ...base, cartId: { $in: cartIds } }, { fields: ['id', 'organizationId'] }),
          ownerEm.find(
            CartPromotionApplication,
            { ...base, cartId: { $in: cartIds } },
            { fields: ['id', 'organizationId'] },
          ),
          ownerEm.find(
            CartIdempotencyKey,
            { ...base, cartId: { $in: cartIds } },
            { fields: ['id', 'organizationId'] },
          ),
          ownerEm.find(CartMergeLog, {
            ...base,
            $or: [
              { sourceCartId: { $in: cartIds } },
              { targetCartId: { $in: cartIds } },
              { proposalCartId: { $in: cartIds } },
            ],
          }),
          ownerEm.find(
            Cart,
            {
              ...base,
              proposedToCartId: { $in: cartIds },
              id: { $nin: cartIds },
            },
            { fields: ['id', 'proposedToCartId'] },
          ),
        ])

        const hardDelete = resolveEffectiveEraseMode(opts, 'delete') === 'hard_delete'
        const restrictedCartIds = new Set(
          externalProposals
            .map((proposal) => proposal.proposedToCartId)
            .filter((cartId): cartId is string => Boolean(cartId)),
        )
        const cartIdsForLog = (log: CartMergeLog) => [
          log.sourceCartId, log.targetCartId, ...(log.proposalCartId ? [log.proposalCartId] : []),
        ]
        for (const log of mergeLogs) {
          const linkedIds = cartIdsForLog(log)
          if (linkedIds.some((cartId) => !cartIdSet.has(cartId))) {
            for (const cartId of linkedIds) {
              if (cartIdSet.has(cartId)) restrictedCartIds.add(cartId)
            }
          }
        }
        const cartsById = new Map(carts.map((cart) => [cart.id, cart]))
        for (const cartId of restrictedCartIds) {
          const proposedTo = cartsById.get(cartId)?.proposedToCartId
          if (proposedTo && cartIdSet.has(proposedTo)) restrictedCartIds.add(proposedTo)
        }
        const restrictedCarts = carts.filter((cart) => restrictedCartIds.has(cart.id))
        const retained: PrivacyEraseResult['retained'] = restrictedCarts.length > 0 ? [{
          table: 'carts',
          count: restrictedCarts.length,
          reason: 'other_party',
          retainedUntil: null,
          ...(request.subject ? { subject: request.subject } : {}),
        }] : []
        if (hardDelete && !opts.fallbackToAnonymize && restrictedCarts.length > 0) {
          return {
            ...emptyEraseResult(),
            retained,
            blockers: [{
              table: 'carts',
              count: restrictedCarts.length,
              reason: 'referential_integrity',
              canFallbackAnonymize: true,
              ...(request.subject ? { subject: request.subject } : {}),
            }],
            tableBreakdown: [{
              table: 'carts',
              action: 'blocked',
              count: restrictedCarts.length,
              reason: 'referential_integrity',
            }],
          }
        }

        const deletableCarts = hardDelete ? carts.filter((cart) => !restrictedCartIds.has(cart.id)) : []
        const deletableIds = new Set(deletableCarts.map((cart) => cart.id))
        const anonymizableCarts = carts.filter((cart) => !deletableIds.has(cart.id))
        const deletedLogs = hardDelete ? mergeLogs.filter((log) => cartIdsForLog(log).every((id) => cartIdSet.has(id))) : []
        const deletedLogIds = new Set(deletedLogs.map((log) => log.id))
        const anonymizableLogs = mergeLogs.filter((log) => !deletedLogIds.has(log.id))

        const deletedRefs: PrivacyRecordRef[] = [
          ...lines.map((row) => ({
            entityType: 'cart:cart_line',
            recordId: row.id,
            organizationId: row.organizationId ?? null,
          })),
          ...promotionApplications.map((row) => ({
            entityType: 'cart:cart_promotion_application',
            recordId: row.id,
            organizationId: row.organizationId ?? null,
          })),
          ...idempotencyKeys.map((row) => ({
            entityType: 'cart:cart_idempotency_key',
            recordId: row.id,
            organizationId: row.organizationId ?? null,
          })),
          ...deletedLogs.map((log) => ({
            entityType: 'cart:cart_merge_log',
            recordId: log.id,
            organizationId: log.organizationId ?? null,
          })),
          ...deletableCarts.map((cart) => ({
            entityType: 'cart:cart',
            recordId: cart.id,
            organizationId: cart.organizationId ?? null,
          })),
        ]

        const anonymizedRefs: PrivacyRecordRef[] = [
          ...anonymizableLogs.map((log) => ({
            entityType: 'cart:cart_merge_log',
            recordId: log.id,
            organizationId: log.organizationId ?? null,
          })),
          ...anonymizableCarts.map((cart) => ({
            entityType: 'cart:cart',
            recordId: cart.id,
            organizationId: cart.organizationId ?? null,
          })),
        ]

        const touched = [...deletedRefs, ...anonymizedRefs]
        const deletedCount = deletedRefs.length
        const anonymizedCount = anonymizedRefs.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(deletableCarts.length > 0
            ? [{ table: 'carts', action: 'delete' as const, count: deletableCarts.length }]
            : []),
          ...(anonymizableCarts.length > 0
            ? [{ table: 'carts', action: 'anonymize' as const, count: anonymizableCarts.length }]
            : []),
          ...(lines.length > 0 ? [{ table: 'cart_lines', action: 'delete' as const, count: lines.length }] : []),
          ...(promotionApplications.length > 0
            ? [{ table: 'cart_promotion_applications', action: 'delete' as const, count: promotionApplications.length }]
            : []),
          ...(idempotencyKeys.length > 0
            ? [{ table: 'cart_idempotency_keys', action: 'delete' as const, count: idempotencyKeys.length }]
            : []),
          ...(deletedLogs.length > 0
            ? [{ table: 'cart_merge_logs', action: 'delete' as const, count: deletedLogs.length }]
            : []),
          ...(anonymizableLogs.length > 0
            ? [{ table: 'cart_merge_logs', action: 'anonymize' as const, count: anonymizableLogs.length }]
            : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const subjectActorId = request.subject?.id ?? null

        const mutate = async (tx: EntityManager) => {
          if (deletedLogs.length > 0) {
            await tx.nativeDelete(CartMergeLog, { ...base, id: { $in: Array.from(deletedLogIds) } })
          }
          if (anonymizableLogs.length > 0) {
            const managedLogs = await tx.find(CartMergeLog, {
              ...base,
              id: { $in: anonymizableLogs.map((log) => log.id) },
            })
            for (const log of managedLogs) {
              // `source_snapshot` is NOT NULL in schema; clear to empty array
              log.sourceSnapshot = []
              if (subjectActorId && log.mergedByActorId === subjectActorId) {
                log.mergedByActorId = null
              }
            }
          }

          if (idempotencyKeys.length > 0) {
            await tx.nativeDelete(CartIdempotencyKey, { ...base, cartId: { $in: cartIds } })
          }
          if (promotionApplications.length > 0) {
            await tx.nativeDelete(CartPromotionApplication, { ...base, cartId: { $in: cartIds } })
          }
          if (lines.length > 0) {
            await tx.nativeDelete(CartLine, { ...base, cartId: { $in: cartIds } })
          }

          if (anonymizableCarts.length > 0) {
            const managedCarts = await findWithDecryption(
              tx,
              Cart,
              { ...base, id: { $in: anonymizableCarts.map((cart) => cart.id) } },
              undefined,
              { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId },
            )
            for (const cart of managedCarts) {
              cart.customerId = null
              cart.customerIds = null
              cart.customerUserId = null
              cart.customerGroupIds = []
              cart.email = null
              cart.note = null
              cart.metadata = null
              cart.assortmentScopeHash = null
              cart.buyerDigest = 'anonymized'
              cart.status = 'expired'
            }
          }

          if (deletableCarts.length > 0) {
            // Delete proposal carts first so self-FK `proposed_to_cart_id` (`restrict`) is satisfied
            const proposalIds = deletableCarts
              .filter((cart) => cart.kind === 'proposal')
              .map((cart) => cart.id)
            const basketIds = deletableCarts
              .filter((cart) => cart.kind !== 'proposal')
              .map((cart) => cart.id)
            if (proposalIds.length > 0) {
              await tx.nativeDelete(Cart, { ...base, id: { $in: proposalIds } })
            }
            if (basketIds.length > 0) {
              await tx.nativeDelete(Cart, { ...base, id: { $in: basketIds } })
            }
          }

          await tx.flush()
        }

        if (ownerTx) await mutate(ownerTx)
        else await em.fork().transactional(mutate)

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
          touched,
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
  }
}
