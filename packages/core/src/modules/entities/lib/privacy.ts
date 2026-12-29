import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND,
  extractLookupIdentifiers,
  getPrivacyEntitySubjectLinks,
  normalizePrivacyIdentifier,
  type PrivacyCountResult,
  type PrivacyEntitySubjectLink,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyPostEraseContext,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { CustomFieldDef, CustomFieldValue } from '../data/entities'

export const DEFAULT_CUSTOM_FIELD_SCAN_BATCH_SIZE = 500
export const DEFAULT_CUSTOM_FIELD_SCAN_BUDGET_MS = 30_000

export type ExportedCustomFieldValue = {
  id: string
  entityId: string
  recordId: string
  fieldKey: string
  value: unknown
  organizationId: string | null
  createdAt: string
  deletedAt: string | null
}

export interface EntitiesPrivacyService {
  exportValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<ExportedCustomFieldValue[]>
  countValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<number>
  deleteValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<number>
}

const ENTITY_ID_TO_SUBJECT_KIND: Record<string, string> = {
  ...DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND,
}

const SUBJECT_KIND_TO_ENTITY_IDS: Record<string, string[]> = {
  'customers:person': ['customers:customer_entity'],
  'auth:user': ['auth:user'],
  'customer_accounts:user': ['customer_accounts:customer_user'],
  'staff:team_member': ['staff:staff_team_member'],
}

export function mapEntityIdToSubjectKind(entityId: string): string {
  return ENTITY_ID_TO_SUBJECT_KIND[entityId] ?? entityId
}

export function mapSubjectKindToEntityIds(subjectKind: string): string[] {
  return Object.prototype.hasOwnProperty.call(SUBJECT_KIND_TO_ENTITY_IDS, subjectKind)
    ? [...SUBJECT_KIND_TO_ENTITY_IDS[subjectKind]]
    : []
}

function rawValueFromRow(row: CustomFieldValue): unknown {
  if (row.valueText !== undefined && row.valueText !== null) return row.valueText
  if (row.valueMultiline !== undefined && row.valueMultiline !== null) return row.valueMultiline
  if (row.valueInt !== undefined && row.valueInt !== null) return row.valueInt
  if (row.valueFloat !== undefined && row.valueFloat !== null) return row.valueFloat
  if (row.valueBool !== undefined && row.valueBool !== null) return row.valueBool
  return null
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

function defScopeScore(def: CustomFieldDef): number {
  return (def.tenantId ? 2 : 0) + (def.organizationId ? 1 : 0)
}

async function loadBestDefsForEntities(
  em: EntityManager,
  scope: PrivacyScope,
  entityIds: readonly string[],
): Promise<Map<string, CustomFieldDef>> {
  if (entityIds.length === 0) return new Map()
  const where: Record<string, unknown> = {
    entityId: { $in: Array.from(new Set(entityIds)) },
    deletedAt: null,
    $and: [
      { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] },
      ...(scope.organizationId
        ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
        : []),
    ],
  }
  const defs = await em.find(CustomFieldDef, where)
  const best = new Map<string, CustomFieldDef>()
  for (const def of defs) {
    const mapKey = `${def.entityId}\0${def.key}`
    const prev = best.get(mapKey)
    if (!prev) {
      best.set(mapKey, def)
      continue
    }
    const scoreDiff = defScopeScore(def) - defScopeScore(prev)
    if (scoreDiff > 0 || (scoreDiff === 0 && (def.updatedAt?.getTime() ?? 0) >= (prev.updatedAt?.getTime() ?? 0))) {
      best.set(mapKey, def)
    }
  }
  return best
}

export function createEntitiesPrivacyService(
  em: EntityManager,
  encryptionService: TenantDataEncryptionService | null = null,
): EntitiesPrivacyService {
  return {
    async countValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<number> {
      if (!scope.tenantId || refs.length === 0) return 0
      const uniqueRefs = Array.from(
        new Map(
          refs
            .filter((ref) => ref.entityType && ref.recordId)
            .map((ref) => [`${ref.entityType}\0${ref.recordId}`, ref]),
        ).values(),
      )
      if (uniqueRefs.length === 0) return 0

      let total = 0
      const batchSize = 100
      for (let offset = 0; offset < uniqueRefs.length; offset += batchSize) {
        const batch = uniqueRefs.slice(offset, offset + batchSize)
        const where: Record<string, unknown> = {
          tenantId: scope.tenantId,
          $and: [
            { $or: batch.map((ref) => ({ entityId: ref.entityType, recordId: ref.recordId })) },
            ...(scope.organizationId
              ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
              : []),
          ],
        }
        total += await em.count(CustomFieldValue, where)
      }
      return total
    },

    async exportValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<ExportedCustomFieldValue[]> {
      if (!scope.tenantId || refs.length === 0) return []
      const uniqueRefs = Array.from(
        new Map(
          refs
            .filter((ref) => ref.entityType && ref.recordId)
            .map((ref) => [`${ref.entityType}\0${ref.recordId}`, ref]),
        ).values(),
      )
      if (uniqueRefs.length === 0) return []

      const defsByKey = await loadBestDefsForEntities(
        em,
        scope,
        uniqueRefs.map((ref) => ref.entityType),
      )
      const dekCache = new Map<string | null, string | null>()
      const results: ExportedCustomFieldValue[] = []
      const batchSize = 100

      for (let offset = 0; offset < uniqueRefs.length; offset += batchSize) {
        const batch = uniqueRefs.slice(offset, offset + batchSize)
        const where: Record<string, unknown> = {
          tenantId: scope.tenantId,
          $and: [
            { $or: batch.map((ref) => ({ entityId: ref.entityType, recordId: ref.recordId })) },
            ...(scope.organizationId
              ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
              : []),
          ],
        }
        const rows = await em.find(CustomFieldValue, where, { orderBy: { id: 'asc' } })
        for (const row of rows) {
          const def = defsByKey.get(`${row.entityId}\0${row.fieldKey}`)
          const rawValue = rawValueFromRow(row)
          const value =
            typeof rawValue === 'string' && (def?.configJson?.encrypted === true || encryptionService !== null)
              ? await decryptCustomFieldValue(rawValue, scope.tenantId, encryptionService, dekCache, {
                  kind: def?.kind,
                })
              : rawValue
          results.push({
            id: row.id,
            entityId: row.entityId,
            recordId: row.recordId,
            fieldKey: row.fieldKey,
            value,
            organizationId: row.organizationId ?? null,
            createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt ?? ''),
            deletedAt: row.deletedAt instanceof Date ? row.deletedAt.toISOString() : row.deletedAt ? String(row.deletedAt) : null,
          })
        }
      }

      return results
    },

    async deleteValues(scope: PrivacyScope, refs: readonly PrivacyRecordRef[]): Promise<number> {
      if (!scope.tenantId || refs.length === 0) return 0
      const uniqueRefs = Array.from(
        new Map(
          refs
            .filter((ref) => ref.entityType && ref.recordId)
            .filter((ref) => {
              if (!scope.organizationId) return true
              if (ref.organizationId === undefined || ref.organizationId === null) return true
              return ref.organizationId === scope.organizationId
            })
            .map((ref) => [`${ref.entityType}\0${ref.recordId}\0${ref.organizationId ?? ''}`, ref]),
        ).values(),
      )
      if (uniqueRefs.length === 0) return 0

      let deleted = 0
      const batchSize = 100
      for (let offset = 0; offset < uniqueRefs.length; offset += batchSize) {
        const batch = uniqueRefs.slice(offset, offset + batchSize)
        const refClauses = batch.map((ref) => {
          if (ref.organizationId === null) {
            return { entityId: ref.entityType, recordId: ref.recordId, organizationId: null }
          }
          if (typeof ref.organizationId === 'string' && ref.organizationId.length > 0) {
            return { entityId: ref.entityType, recordId: ref.recordId, organizationId: ref.organizationId }
          }
          return { entityId: ref.entityType, recordId: ref.recordId }
        })
        const where: Record<string, unknown> = {
          tenantId: scope.tenantId,
          $and: [
            { $or: refClauses },
            ...(scope.organizationId
              ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
              : []),
          ],
        }
        // Physically hard-delete both live and soft-deleted custom field values.
        deleted += await em.nativeDelete(CustomFieldValue, where)
      }
      return deleted
    },
  }
}

export type EntitiesPrivacyHandlerOptions = {
  batchSize?: number
  defaultBudgetMs?: number
  now?: () => number
  subjectLinks?: readonly PrivacyEntitySubjectLink[]
}

export function createEntitiesPrivacyHandler(
  em: EntityManager,
  entitiesPrivacyService: EntitiesPrivacyService,
  encryptionService: TenantDataEncryptionService | null = null,
  options: EntitiesPrivacyHandlerOptions = {},
): PrivacyHandler {
  const batchSize = options.batchSize ?? DEFAULT_CUSTOM_FIELD_SCAN_BATCH_SIZE
  const defaultBudgetMs = options.defaultBudgetMs ?? DEFAULT_CUSTOM_FIELD_SCAN_BUDGET_MS
  const now = options.now ?? (() => Date.now())
  const resolveActiveLinks = (): readonly PrivacyEntitySubjectLink[] =>
    options.subjectLinks ?? getPrivacyEntitySubjectLinks()

  const buildRecordRefsForSubject = async (
    scope: PrivacyScope,
    subject: PrivacySubject,
  ): Promise<PrivacyRecordRef[]> => {
    const refs: PrivacyRecordRef[] = mapSubjectKindToEntityIds(subject.kind).map((entityType) => ({
      entityType,
      recordId: subject.id,
    }))
    for (const link of resolveActiveLinks()) {
      if (link.subjectKind !== subject.kind) continue
      const linkedRecordIds = await link.resolveRecordIdsForSubject(em, scope, subject.id)
      for (const recordId of linkedRecordIds) {
        refs.push({ entityType: link.entityId, recordId })
      }
    }
    return refs
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      const identifiers = extractLookupIdentifiers(lookup)
      if (!scope.tenantId || identifiers.length === 0) return []

      const valuesByKind = new Map<string, Set<string>>()
      for (const id of identifiers) {
        const set = valuesByKind.get(id.kind) ?? new Set<string>()
        set.add(id.value)
        valuesByKind.set(id.kind, set)
      }

      const defsWhere: Record<string, unknown> = {
        deletedAt: null,
        isActive: true,
        $and: [
          { $or: [{ tenantId: scope.tenantId }, { tenantId: null }] },
          ...(scope.organizationId
            ? [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }]
            : []),
        ],
      }
      const allDefs = await em.find(CustomFieldDef, defsWhere)

      const bestByEntityKey = new Map<string, CustomFieldDef>()
      for (const def of allDefs) {
        const mapKey = `${def.entityId}\0${def.key}`
        const prev = bestByEntityKey.get(mapKey)
        if (!prev || defScopeScore(def) >= defScopeScore(prev)) {
          bestByEntityKey.set(mapKey, def)
        }
      }

      const activeLinks = resolveActiveLinks()
      const linkByEntityId = new Map<string, PrivacyEntitySubjectLink>(
        activeLinks.map((link) => [link.entityId, link]),
      )

      const flaggedDefs = Array.from(bestByEntityKey.values()).filter((def) => {
        const kind = typeof def.configJson?.privacyIdentifierKind === 'string'
          ? def.configJson.privacyIdentifierKind.trim()
          : ''
        if (kind.length === 0 || !valuesByKind.has(kind)) return false
        return (
          Object.prototype.hasOwnProperty.call(ENTITY_ID_TO_SUBJECT_KIND, def.entityId) ||
          linkByEntityId.has(def.entityId)
        )
      })

      if (flaggedDefs.length === 0) return []

      const deadline = opts?.deadlineMs ?? now() + defaultBudgetMs
      const dekCache = new Map<string | null, string | null>()
      const matched = new Map<string, PrivacySubject>()
      const baseScope = scopeWhere(scope)

      for (const def of flaggedDefs) {
        const identifierKind = String(def.configJson?.privacyIdentifierKind).trim()
        const targetValues = valuesByKind.get(identifierKind)
        if (!targetValues || targetValues.size === 0) continue

        const entityLink = linkByEntityId.get(def.entityId)
        const pendingLinkedRecordIds = new Set<string>()
        let timedOut = false

        let lastId: string | null = null
        for (;;) {
          if (now() >= deadline) {
            opts?.markScanIncomplete?.()
            timedOut = true
            break
          }

          const where: Record<string, unknown> = {
            ...baseScope,
            entityId: def.entityId,
            fieldKey: def.key,
            ...(lastId ? { id: { $gt: lastId } } : {}),
          }
          const batch = await em.find(CustomFieldValue, where, {
            orderBy: { id: 'asc' },
            limit: batchSize,
          })
          if (batch.length === 0) break

          for (const row of batch) {
            lastId = row.id
            const rawValue = rawValueFromRow(row)
            if (rawValue === null || rawValue === undefined) continue
            const decrypted =
              typeof rawValue === 'string' && (def.configJson?.encrypted === true || encryptionService !== null)
                ? await decryptCustomFieldValue(rawValue, scope.tenantId, encryptionService, dekCache, {
                    kind: def.kind,
                  })
                : rawValue
            if (decrypted === null || decrypted === undefined) continue
            if (typeof decrypted === 'string' && looksLikeEncryptedPayload(decrypted)) {
              opts?.markScanIncomplete?.()
              continue
            }
            const normalized = normalizePrivacyIdentifier({
              kind: identifierKind,
              value: String(decrypted),
            })
            if (targetValues.has(normalized.value)) {
              if (entityLink) {
                pendingLinkedRecordIds.add(row.recordId)
              } else {
                const subjectKind = mapEntityIdToSubjectKind(def.entityId)
                const dedupeKey = `${subjectKind}\0${row.recordId}`
                if (!matched.has(dedupeKey)) {
                  matched.set(dedupeKey, { kind: subjectKind, id: row.recordId })
                }
              }
            }
          }

          if (batch.length < batchSize) break
        }

        if (entityLink && pendingLinkedRecordIds.size > 0) {
          const resolvedSubjects = await entityLink.resolveSubjectIdsForRecords(
            em,
            scope,
            Array.from(pendingLinkedRecordIds),
          )
          for (const subjectId of resolvedSubjects.values()) {
            const dedupeKey = `${entityLink.subjectKind}\0${subjectId}`
            if (!matched.has(dedupeKey)) {
              matched.set(dedupeKey, { kind: entityLink.subjectKind, id: subjectId })
            }
          }
        }

        if (timedOut) {
          return Array.from(matched.values())
        }
      }

      return Array.from(matched.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject) {
        return { sections: [], files: 0 }
      }
      const refs = await buildRecordRefsForSubject(request.scope, request.subject)
      const count = await entitiesPrivacyService.countValues(request.scope, refs)
      return {
        sections: count > 0 ? [{ key: 'custom_field_values', records: count }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (!request.subject) {
        return { sections: [] }
      }
      const refs = await buildRecordRefsForSubject(request.scope, request.subject)
      const values = await entitiesPrivacyService.exportValues(request.scope, refs)
      return {
        sections: values.length > 0 ? [{ key: 'custom_field_values', records: values }] : [],
      }
    },

    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const targetRefs: PrivacyRecordRef[] =
        opts.previousPending?.refs && opts.previousPending.refs.length > 0
          ? [...opts.previousPending.refs]
          : [...context.touchedRefs]

      if (!opts.previousPending?.refs) {
        for (const subject of context.subjects) {
          const subjectRefs = await buildRecordRefsForSubject(context.scope, subject)
          for (const ref of subjectRefs) {
            targetRefs.push(ref)
          }
        }
      }

      if (targetRefs.length === 0) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: [],
        }
      }

      if (opts.dryRun) {
        const count = await entitiesPrivacyService.countValues(context.scope, targetRefs)
        return {
          deleted: count,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: count > 0
            ? [{ table: 'custom_field_values', action: 'delete', count }]
            : [],
        }
      }

      const deleted = await entitiesPrivacyService.deleteValues(context.scope, targetRefs)
      return {
        deleted,
        anonymized: 0,
        retained: [],
        touched: [],
        filesToDelete: [],
        tableBreakdown: deleted > 0
          ? [{ table: 'custom_field_values', action: 'delete', count: deleted }]
          : [],
        pending: null,
      }
    },
  }
}
