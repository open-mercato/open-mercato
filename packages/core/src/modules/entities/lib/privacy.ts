import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  extractLookupIdentifiers,
  normalizePrivacyIdentifier,
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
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
}

const ENTITY_ID_TO_SUBJECT_KIND: Record<string, string> = {
  'customers:customer_entity': 'customers:person',
  'auth:user': 'auth:user',
  'customer_accounts:customer_user': 'customer_accounts:user',
  'staff:staff_team_member': 'staff:team_member',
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
  return SUBJECT_KIND_TO_ENTITY_IDS[subjectKind] ?? [subjectKind]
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
  }
}

export type EntitiesPrivacyHandlerOptions = {
  batchSize?: number
  defaultBudgetMs?: number
  now?: () => number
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

      const flaggedDefs = Array.from(bestByEntityKey.values()).filter((def) => {
        const kind = typeof def.configJson?.privacyIdentifierKind === 'string'
          ? def.configJson.privacyIdentifierKind.trim()
          : ''
        return kind.length > 0 && valuesByKind.has(kind)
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

        let lastId: string | null = null
        for (;;) {
          if (now() >= deadline) {
            opts?.markScanIncomplete?.()
            return Array.from(matched.values())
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
            const normalized = normalizePrivacyIdentifier({
              kind: identifierKind,
              value: String(decrypted),
            })
            if (targetValues.has(normalized.value)) {
              const subjectKind = mapEntityIdToSubjectKind(def.entityId)
              const dedupeKey = `${subjectKind}\0${row.recordId}`
              if (!matched.has(dedupeKey)) {
                matched.set(dedupeKey, { kind: subjectKind, id: row.recordId })
              }
            }
          }

          if (batch.length < batchSize) break
        }
      }

      return Array.from(matched.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (!request.subject) {
        return { sections: [], files: 0 }
      }
      const entityIds = mapSubjectKindToEntityIds(request.subject.kind)
      const refs: PrivacyRecordRef[] = entityIds.map((entityType) => ({
        entityType,
        recordId: request.subject!.id,
      }))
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
      const entityIds = mapSubjectKindToEntityIds(request.subject.kind)
      const refs: PrivacyRecordRef[] = entityIds.map((entityType) => ({
        entityType,
        recordId: request.subject!.id,
      }))
      const values = await entitiesPrivacyService.exportValues(request.scope, refs)
      return {
        sections: values.length > 0 ? [{ key: 'custom_field_values', records: values }] : [],
      }
    },
  }
}
