import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { CodeReservation, CodeUsage, PromotionUsage } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

export function createPromotionsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length === 0) return []

      const base = scopeWhere(scope)
      const [reservations, codeUsages, promotionUsages] = await Promise.all([
        em.find(CodeReservation, { ...base, customerId: { $in: personIds } }, { fields: ['customerId'] }),
        em.find(CodeUsage, { ...base, customerId: { $in: personIds } }, { fields: ['customerId'] }),
        em.find(PromotionUsage, { ...base, customerId: { $in: personIds } }, { fields: ['customerId'] }),
      ])

      const found = new Map<string, PrivacySubject>()
      for (const row of [...reservations, ...codeUsages, ...promotionUsages]) {
        if (row.customerId && UUID_RE.test(row.customerId)) {
          found.set(row.customerId, { kind: 'customers:person', id: row.customerId })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject || request.subject.kind !== 'customers:person' || !request.scope.tenantId) {
        return { sections: [], files: 0 }
      }
      const base = scopeWhere(request.scope)
      const customerId = request.subject.id
      const [reservations, codeUsages, promotionUsages] = await Promise.all([
        em.count(CodeReservation, { ...base, customerId }),
        em.count(CodeUsage, { ...base, customerId }),
        em.count(PromotionUsage, { ...base, customerId }),
      ])

      return {
        sections: [
          ...(reservations > 0 ? [{ key: 'promotion_code_reservations', records: reservations }] : []),
          ...(codeUsages > 0 ? [{ key: 'promotion_code_usages', records: codeUsages }] : []),
          ...(promotionUsages > 0 ? [{ key: 'promotion_usages', records: promotionUsages }] : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject || request.subject.kind !== 'customers:person' || !request.scope.tenantId) {
        return { sections: [] }
      }
      const base = scopeWhere(request.scope)
      const customerId = request.subject.id
      const [reservations, codeUsages, promotionUsages] = await Promise.all([
        em.find(CodeReservation, { ...base, customerId }, { orderBy: { createdAt: 'asc' } }),
        em.find(CodeUsage, { ...base, customerId }, { orderBy: { usedAt: 'asc' } }),
        em.find(PromotionUsage, { ...base, customerId }, { orderBy: { registeredAt: 'asc' } }),
      ])

      const sections: PrivacyExportResult['sections'] = []
      if (reservations.length > 0) {
        sections.push({
          key: 'promotion_code_reservations',
          records: reservations.map((row) => ({
            id: row.id,
            codeId: row.codeId,
            codeString: row.codeString,
            cartId: row.cartId,
            customerId: row.customerId ?? null,
            createdAt: toIso(row.createdAt),
            expiresAt: toIso(row.expiresAt),
          })),
        })
      }
      if (codeUsages.length > 0) {
        sections.push({
          key: 'promotion_code_usages',
          records: codeUsages.map((row) => ({
            id: row.id,
            codeId: row.codeId,
            cartId: row.cartId ?? null,
            orderId: row.orderId ?? null,
            customerId: row.customerId ?? null,
            usedAt: toIso(row.usedAt),
            revertedAt: toIso(row.revertedAt),
          })),
        })
      }
      if (promotionUsages.length > 0) {
        sections.push({
          key: 'promotion_usages',
          records: promotionUsages.map((row) => ({
            id: row.id,
            promotionId: row.promotionId,
            orderId: row.orderId,
            orderType: row.orderType,
            customerId: row.customerId ?? null,
            currency: row.currency,
            totalDiscountAmount: row.totalDiscountAmount,
            registeredAt: toIso(row.registeredAt),
            revertedAt: toIso(row.revertedAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (!request.subject || request.subject.kind !== 'customers:person' || !request.scope.tenantId) {
          return emptyEraseResult()
        }

        const base = scopeWhere(request.scope)
        const customerId = request.subject.id
        const [reservations, codeUsages, promotionUsages] = await Promise.all([
          ownerEm.find(CodeReservation, { ...base, customerId }, { fields: ['id', 'organizationId'] }),
          ownerEm.find(CodeUsage, { ...base, customerId }, { fields: ['id', 'organizationId'] }),
          ownerEm.find(PromotionUsage, { ...base, customerId }, { fields: ['id', 'organizationId'] }),
        ])

        if (reservations.length === 0 && codeUsages.length === 0 && promotionUsages.length === 0) {
          return emptyEraseResult()
        }

        const deletedRefs: PrivacyRecordRef[] = reservations.map((row) => ({
          entityType: 'promotions:code_reservation',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        }))

        const anonymizedRefs: PrivacyRecordRef[] = [
          ...codeUsages.map((row) => ({
            entityType: 'promotions:code_usage',
            recordId: row.id,
            organizationId: row.organizationId ?? null,
          })),
          ...promotionUsages.map((row) => ({
            entityType: 'promotions:promotion_usage',
            recordId: row.id,
            organizationId: row.organizationId ?? null,
          })),
        ]

        const touched = [...deletedRefs, ...anonymizedRefs]
        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(reservations.length > 0
            ? [{ table: 'promotion_code_reservations', action: 'delete' as const, count: reservations.length }]
            : []),
          ...(codeUsages.length > 0
            ? [{ table: 'promotion_code_usages', action: 'anonymize' as const, count: codeUsages.length }]
            : []),
          ...(promotionUsages.length > 0
            ? [{ table: 'promotion_usages', action: 'anonymize' as const, count: promotionUsages.length }]
            : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedRefs.length,
            anonymized: anonymizedRefs.length,
            retained: [],
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const mutate = async (tx: EntityManager) => {
          if (reservations.length > 0) {
            await tx.nativeDelete(CodeReservation, {
              ...base,
              id: { $in: reservations.map((row) => row.id) },
            })
          }
          if (codeUsages.length > 0) {
            const managedCodeUsages = await tx.find(CodeUsage, {
              ...base,
              id: { $in: codeUsages.map((row) => row.id) },
            })
            for (const usage of managedCodeUsages) {
              usage.customerId = null
            }
          }
          if (promotionUsages.length > 0) {
            const managedPromotionUsages = await tx.find(PromotionUsage, {
              ...base,
              id: { $in: promotionUsages.map((row) => row.id) },
            })
            for (const usage of managedPromotionUsages) {
              usage.customerId = null
            }
          }
          await tx.flush()
        }

        if (ownerTx) await mutate(ownerTx)
        else await em.fork().transactional(mutate)

        return {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained: [],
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
