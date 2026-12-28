import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { buildCollectionTags, buildRecordTag, expandResourceAliases } from '@open-mercato/shared/lib/crud/cache'
import { looksLikeEncryptedPayload, TenantDataEncryptionError } from '@open-mercato/shared/lib/encryption/aes'
import {
  decryptCustomEntityDocument,
  isCustomEntityDocumentCiphertext,
  type CustomEntityDocumentField,
} from '@open-mercato/shared/lib/encryption/customEntityDoc'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CUSTOM_ENTITY_OWNER_SUBJECT_ENTITY_IDS,
  CUSTOM_ENTITY_OWNER_SUBJECT_IDENTIFIER_KINDS,
  type CustomEntityOwnerSubjectKind,
  type CustomEntityPrivacyPolicy,
} from '@open-mercato/shared/modules/entities'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { CustomEntityStorage, type CustomFieldDef } from '../data/entities'
import {
  loadScopedActiveCustomFieldDefs,
  PARTY_RELATION_ENTITY_IDS,
  resolveEffectiveCustomEntityPrivacyPolicy,
  validateCustomEntityPrivacyPolicyAgainstDefs,
} from './custom-entity-privacy'

export const DEFAULT_CUSTOM_ENTITY_PRIVACY_BATCH_SIZE = 500

export type CustomEntityPrivacyAttachmentServiceLike = {
  listByRecordRefs?: (
    scope: PrivacyScope,
    refs: readonly { entityType: string; recordId: string; organizationId?: string | null }[],
  ) => Promise<Array<{ attachmentId: string; entityId: string; recordId: string; organizationId?: string | null }>>
}

export type EntitiesCustomRecordsPrivacyHandlerOptions = {
  batchSize?: number
  now?: () => Date
  cache?: CacheStrategy | null
  attachmentService?: CustomEntityPrivacyAttachmentServiceLike | null
}

const CANONICAL_IDENTIFIER_KIND_TO_SUBJECT_KIND: ReadonlyArray<[string, CustomEntityOwnerSubjectKind]> = (
  Object.entries(CUSTOM_ENTITY_OWNER_SUBJECT_IDENTIFIER_KINDS) as Array<[CustomEntityOwnerSubjectKind, string]>
).map(([subjectKind, identifierKind]) => [identifierKind, subjectKind])

function resolveTargetSubjects(request: PrivacyRequest): PrivacySubject[] {
  if (request.subject) {
    return [request.subject]
  }
  const seen = new Set<string>()
  const targets: PrivacySubject[] = []
  for (const [identifierKind, subjectKind] of CANONICAL_IDENTIFIER_KIND_TO_SUBJECT_KIND) {
    for (const id of getLookupValuesByKind(request.lookup, identifierKind)) {
      const trimmed = id.trim()
      if (!trimmed) continue
      const key = `${subjectKind}\0${trimmed}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ kind: subjectKind, id: trimmed })
    }
  }
  return targets
}

type StorageGroup = {
  entityType: string
  organizationId: string | null
  count: number
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function storageScopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function groupWhere(scope: PrivacyScope, group: Pick<StorageGroup, 'entityType' | 'organizationId'>): Record<string, unknown> {
  return {
    tenantId: scope.tenantId,
    entityType: group.entityType,
    organizationId: group.organizationId,
  }
}

async function listStorageGroupsInScope(
  em: EntityManager,
  scope: PrivacyScope,
  batchSize: number,
): Promise<StorageGroup[]> {
  if (!scope.tenantId) return []

  if (typeof em.execute === 'function') {
    const sql = scope.organizationId
      ? `select entity_type as "entityType", organization_id as "organizationId", count(*)::int as "count"
           from custom_entities_storage
          where tenant_id = ?
            and (organization_id = ? or organization_id is null)
          group by entity_type, organization_id
          order by entity_type asc, organization_id asc nulls first`
      : `select entity_type as "entityType", organization_id as "organizationId", count(*)::int as "count"
           from custom_entities_storage
          where tenant_id = ?
          group by entity_type, organization_id
          order by entity_type asc, organization_id asc nulls first`
    const params = scope.organizationId ? [scope.tenantId, scope.organizationId] : [scope.tenantId]
    const raw = await em.execute(sql, params)
    if (Array.isArray(raw)) {
      return raw
        .map((entry: Record<string, unknown>) => ({
          entityType: typeof entry.entityType === 'string' ? entry.entityType : '',
          organizationId: typeof entry.organizationId === 'string' ? entry.organizationId : null,
          count: Number(entry.count ?? 0),
        }))
        .filter((entry) => entry.entityType.length > 0 && entry.count > 0)
    }
  }

  // Fallback for mocked EntityManager instances without em.execute
  const groups = new Map<string, StorageGroup>()
  let lastId: string | null = null
  for (;;) {
    const where: Record<string, unknown> = {
      ...storageScopeWhere(scope),
      ...(lastId ? { id: { $gt: lastId } } : {}),
    }
    const batch = await em.find(CustomEntityStorage, where as any, {
      orderBy: { id: 'asc' },
      limit: batchSize,
    })
    if (batch.length === 0) break
    for (const row of batch) {
      lastId = row.id
      const orgId = row.organizationId ?? null
      const key = `${row.entityType}\0${orgId ?? ''}`
      const existing = groups.get(key)
      if (existing) {
        existing.count += 1
      } else {
        groups.set(key, { entityType: row.entityType, organizationId: orgId, count: 1 })
      }
    }
    if (batch.length < batchSize) break
  }

  return Array.from(groups.values()).sort(
    (a, b) => a.entityType.localeCompare(b.entityType) || (a.organizationId ?? '').localeCompare(b.organizationId ?? ''),
  )
}

function readDocFieldValue(
  doc: Record<string, unknown>,
  key: string,
): { present: boolean; rawKey: string | null; value: unknown } {
  for (const candidate of [key, `cf_${key}`, `cf:${key}`]) {
    if (Object.prototype.hasOwnProperty.call(doc, candidate)) {
      return { present: true, rawKey: candidate, value: doc[candidate] }
    }
  }
  return { present: false, rawKey: null, value: undefined }
}

function containsSurvivingCiphertext(value: unknown): boolean {
  if (typeof value === 'string') {
    return isCustomEntityDocumentCiphertext(value) || looksLikeEncryptedPayload(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSurvivingCiphertext(item))
  }
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) => containsSurvivingCiphertext(item))
  }
  return false
}

function extractNonEmptyStrings(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? [trimmed] : []
  }
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const entry of value) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        if (trimmed.length > 0) out.push(trimmed)
      }
    }
    return out
  }
  return []
}

function isNonEmptyFieldValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((entry) => isNonEmptyFieldValue(entry))
  return true
}

function toDocumentFields(defsByKey: ReadonlyMap<string, CustomFieldDef>): CustomEntityDocumentField[] {
  return Array.from(defsByKey.values()).map((def) => ({
    key: def.key,
    kind: def.kind,
    encrypted: Boolean(def.configJson?.encrypted === true),
  }))
}

async function decryptRowDocument(
  rawDoc: unknown,
  docFields: readonly CustomEntityDocumentField[],
  tenantId: string,
  encryptionService: TenantDataEncryptionService | null,
  dekCache: Map<string | null, string | null>,
): Promise<{ ok: true; doc: Record<string, unknown> } | { ok: false }> {
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return { ok: true, doc: {} }
  }
  const sourceDoc = rawDoc as Record<string, unknown>
  if (!containsSurvivingCiphertext(sourceDoc)) {
    return { ok: true, doc: sourceDoc }
  }
  if (!encryptionService) {
    return { ok: false }
  }
  try {
    const decrypted = await decryptCustomEntityDocument(sourceDoc, docFields, tenantId, encryptionService, dekCache)
    if (containsSurvivingCiphertext(decrypted)) {
      return { ok: false }
    }
    return { ok: true, doc: decrypted }
  } catch (error) {
    if (error instanceof TenantDataEncryptionError || error instanceof EncryptionUnavailableError) {
      return { ok: false }
    }
    return { ok: false }
  }
}

type OwnerMatchOutcome =
  | { status: 'not_matched' }
  | { status: 'matched' }
  | { status: 'mixed_party' }
  | { status: 'undecryptable' }

function evaluateOwnerMatch(
  decryptedDoc: Record<string, unknown>,
  ownerFieldKey: string,
  subjectId: string,
): OwnerMatchOutcome {
  const field = readDocFieldValue(decryptedDoc, ownerFieldKey)
  if (!field.present || field.value === null || field.value === undefined) {
    return { status: 'not_matched' }
  }
  if (containsSurvivingCiphertext(field.value)) {
    return { status: 'undecryptable' }
  }
  if (typeof field.value === 'string') {
    const trimmed = field.value.trim()
    if (!trimmed) return { status: 'not_matched' }
    return trimmed === subjectId ? { status: 'matched' } : { status: 'not_matched' }
  }
  if (Array.isArray(field.value)) {
    const distinct = Array.from(new Set(extractNonEmptyStrings(field.value)))
    if (distinct.length === 0) return { status: 'not_matched' }
    if (distinct.length > 1) {
      return distinct.includes(subjectId) ? { status: 'mixed_party' } : { status: 'not_matched' }
    }
    return distinct[0] === subjectId ? { status: 'matched' } : { status: 'not_matched' }
  }
  return { status: 'undecryptable' }
}

function hasMixedPartyFields(
  decryptedDoc: Record<string, unknown>,
  defsByKey: ReadonlyMap<string, CustomFieldDef>,
  ownerSubjectKind: CustomEntityOwnerSubjectKind,
  ownerFieldKey: string,
  subjectId: string,
): boolean {
  const expectedEntityId = CUSTOM_ENTITY_OWNER_SUBJECT_ENTITY_IDS[ownerSubjectKind]
  const expectedIdKind = CUSTOM_ENTITY_OWNER_SUBJECT_IDENTIFIER_KINDS[ownerSubjectKind]

  for (const def of defsByKey.values()) {
    if (def.key === ownerFieldKey) continue
    const read = readDocFieldValue(decryptedDoc, def.key)
    if (!read.present || !isNonEmptyFieldValue(read.value)) continue

    const cfg = (def.configJson ?? {}) as Record<string, unknown>
    if (def.kind === 'relation') {
      const relatedEntityId = typeof cfg.relatedEntityId === 'string' ? cfg.relatedEntityId.trim() : ''
      if (PARTY_RELATION_ENTITY_IDS.has(relatedEntityId)) {
        if (relatedEntityId !== expectedEntityId) return true
        const values = extractNonEmptyStrings(read.value)
        if (values.length === 0 || values.some((value) => value !== subjectId)) {
          return true
        }
      }
    }

    const idKind = typeof cfg.privacyIdentifierKind === 'string' ? cfg.privacyIdentifierKind.trim() : ''
    if (idKind.length > 0) {
      if (idKind !== expectedIdKind) return true
      const values = extractNonEmptyStrings(read.value)
      if (values.length !== 1 || values[0] !== subjectId) {
        return true
      }
    }
  }
  return false
}

function computeRetainedUntilIso(createdAt: Date | string | null | undefined, retentionDays: number | null | undefined): string | null {
  if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return null
  }
  const baseDate = createdAt instanceof Date ? createdAt : createdAt ? new Date(createdAt) : null
  if (!baseDate || Number.isNaN(baseDate.getTime())) return null
  const expiry = new Date(baseDate.getTime() + retentionDays * 86_400_000)
  return expiry.toISOString().slice(0, 10)
}

function normalizeDocKey(key: string): string {
  return key.replace(/^cf[:_]/, '')
}

function buildAnonymizedDoc(
  recordId: string,
  decryptedDoc: Record<string, unknown>,
  retainedFieldKeys: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { id: recordId }
  for (const key of retainedFieldKeys) {
    const read = readDocFieldValue(decryptedDoc, key)
    if (read.present) {
      next[key] = read.value
    }
  }
  return next
}

function buildLegallyReducedDoc(
  recordId: string,
  rawDoc: Record<string, unknown>,
  decryptedDoc: Record<string, unknown>,
  ownerFieldKey: string,
  retainedFieldKeys: readonly string[],
): { changed: boolean; nextDoc: Record<string, unknown> } {
  const allowedNormalized = new Set<string>(['id', ownerFieldKey, ...retainedFieldKeys])
  const rawKeys = Object.keys(rawDoc)
  const hasDisallowedKeys = rawKeys.some((key) => !allowedNormalized.has(normalizeDocKey(key)))

  const ownerRaw = readDocFieldValue(rawDoc, ownerFieldKey)
  const nextDoc: Record<string, unknown> = {
    id: recordId,
    ...(ownerRaw.present ? { [ownerFieldKey]: ownerRaw.value } : {}),
  }
  for (const key of retainedFieldKeys) {
    const read = readDocFieldValue(decryptedDoc, key)
    if (read.present) {
      nextDoc[key] = read.value
    }
  }

  return { changed: hasDisallowedKeys, nextDoc }
}

function mergeBreakdownEntries(entries: readonly PrivacyEraseTableBreakdown[]): PrivacyEraseTableBreakdown[] {
  const map = new Map<string, PrivacyEraseTableBreakdown>()
  for (const entry of entries) {
    const key = `${entry.table}\0${entry.action}\0${entry.reason ?? ''}`
    const existing = map.get(key)
    if (!existing) {
      map.set(key, { ...entry })
    } else {
      existing.count += entry.count
    }
  }
  return Array.from(map.values())
}

function mergeRetainedEntries(entries: readonly PrivacyRetainedEntry[]): PrivacyRetainedEntry[] {
  const map = new Map<string, PrivacyRetainedEntry>()
  for (const entry of entries) {
    const key = [
      entry.table,
      entry.reason,
      entry.retainedUntil ?? '',
      entry.disposition ?? '',
      entry.subject ? `${entry.subject.kind}:${entry.subject.id}` : '',
      entry.requiresRootRef ? `${entry.requiresRootRef.kind}:${entry.requiresRootRef.id}` : '',
    ].join('\0')
    const existing = map.get(key)
    if (!existing) {
      map.set(key, { ...entry })
    } else {
      existing.count += entry.count
    }
  }
  return Array.from(map.values())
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

async function scanGroupRows(
  em: EntityManager,
  scope: PrivacyScope,
  group: StorageGroup,
  batchSize: number,
  onRow: (row: CustomEntityStorage) => Promise<void>,
  lockRows = false,
): Promise<void> {
  let lastId: string | null = null
  for (;;) {
    const where: Record<string, unknown> = {
      ...groupWhere(scope, group),
      ...(lastId ? { id: { $gt: lastId } } : {}),
    }
    const batch = await em.find(CustomEntityStorage, where as any, {
      orderBy: { id: 'asc' },
      limit: batchSize,
      ...(lockRows ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}),
    })
    if (batch.length === 0) break
    for (const row of batch) {
      lastId = row.id
      await onRow(row)
    }
    if (batch.length < batchSize) break
  }
}

export function createEntitiesCustomRecordsPrivacyHandler(
  em: EntityManager,
  encryptionService: TenantDataEncryptionService | null = null,
  options: EntitiesCustomRecordsPrivacyHandlerOptions = {},
): PrivacyHandler {
  const batchSize = options.batchSize ?? DEFAULT_CUSTOM_ENTITY_PRIVACY_BATCH_SIZE
  const nowFn = options.now ?? (() => new Date())
  const cache = options.cache ?? null
  const attachmentService = options.attachmentService ?? null

  const collectExportableRecords = async (
    request: PrivacyRequest,
    mode: 'count' | 'export',
  ): Promise<{ count: number; records: Array<Record<string, unknown>> }> => {
    const targetSubjects = resolveTargetSubjects(request)
    if (!request.scope.tenantId || targetSubjects.length === 0) {
      return { count: 0, records: [] }
    }
    const groups = await listStorageGroupsInScope(em, request.scope, batchSize)
    if (groups.length === 0) return { count: 0, records: [] }

    const dekCache = new Map<string | null, string | null>()
    let count = 0
    const records: Array<Record<string, unknown>> = []

    for (const group of groups) {
      const resolved = await resolveEffectiveCustomEntityPrivacyPolicy(em, group.entityType, {
        tenantId: request.scope.tenantId,
        organizationId: group.organizationId,
      })
      if (resolved.invalidStoredPolicy) continue
      const policy = resolved.policy

      const isExportEligible =
        policy.classification === 'subject_owned' ||
        (policy.classification === 'legal_retention' &&
          Boolean(policy.ownerSubjectKind) &&
          Boolean(policy.ownerFieldKey) &&
          (policy.exportFieldKeys?.length ?? 0) > 0)

      if (!isExportEligible || !policy.ownerSubjectKind || !policy.ownerFieldKey) continue
      const matchingSubjects = targetSubjects.filter((s) => s.kind === policy.ownerSubjectKind)
      if (matchingSubjects.length === 0) continue

      const defsByKey = await loadScopedActiveCustomFieldDefs(em, group.entityType, {
        tenantId: request.scope.tenantId,
        organizationId: group.organizationId,
      })
      const validation = validateCustomEntityPrivacyPolicyAgainstDefs(policy, defsByKey)
      if (!validation.ok) continue

      const docFields = toDocumentFields(defsByKey)
      const ownerFieldKey = policy.ownerFieldKey
      const ownerSubjectKind = policy.ownerSubjectKind
      const exportFieldKeys = policy.exportFieldKeys ?? []

      await scanGroupRows(em, request.scope, group, batchSize, async (row) => {
        const decryptedResult = await decryptRowDocument(
          row.doc,
          docFields,
          request.scope.tenantId,
          encryptionService,
          dekCache,
        )
        if (!decryptedResult.ok) {
          if (mode === 'export') {
            throw new Error(`custom_entity_record_undecryptable:${row.entityType}`)
          }
          return
        }
        let matchedSubject: PrivacySubject | null = null
        for (const candidate of matchingSubjects) {
          const match = evaluateOwnerMatch(decryptedResult.doc, ownerFieldKey, candidate.id)
          if (match.status === 'undecryptable') {
            if (mode === 'export') {
              throw new Error(`custom_entity_record_undecryptable:${row.entityType}`)
            }
            return
          }
          if (match.status === 'matched') {
            matchedSubject = candidate
            break
          }
        }
        if (!matchedSubject) return
        if (hasMixedPartyFields(decryptedResult.doc, defsByKey, ownerSubjectKind, ownerFieldKey, matchedSubject.id)) {
          return
        }

        count += 1
        if (mode === 'export') {
          const fields: Record<string, unknown> = {}
          for (const key of exportFieldKeys) {
            const read = readDocFieldValue(decryptedResult.doc, key)
            if (read.present) {
              fields[key] = read.value
            }
          }
          records.push({
            id: row.entityId,
            entityType: row.entityType,
            organizationId: row.organizationId ?? null,
            createdAt: toIso(row.createdAt),
            updatedAt: toIso(row.updatedAt),
            deletedAt: toIso(row.deletedAt),
            anonymizedAt: toIso(row.anonymizedAt),
            fields,
          })
        }
      })
    }

    return { count, records }
  }

  const runEraseInEm = async (
    tx: EntityManager,
    request: PrivacyRequest,
    opts: PrivacyEraseOptions,
    inTransaction: boolean,
  ): Promise<PrivacyEraseResult> => {
    const scope = request.scope
    if (!scope.tenantId) return emptyEraseResult()

    const effectiveMode = resolveEffectiveEraseMode(opts, 'delete')
    const fallbackToAnonymize = opts.fallbackToAnonymize === true
    const targetSubjects = resolveTargetSubjects(request)
    const lockRows = !opts.dryRun && inTransaction

    const groups = await listStorageGroupsInScope(tx, scope, batchSize)
    if (groups.length === 0) return emptyEraseResult()

    const blockers: PrivacyEraseBlocker[] = []
    const retained: PrivacyRetainedEntry[] = []
    const breakdowns: PrivacyEraseTableBreakdown[] = []
    const filesToDeleteSet = new Set<string>()
    const dekCache = new Map<string | null, string | null>()

    const plannedDeletes: Array<{ row: CustomEntityStorage; ref: PrivacyRecordRef }> = []
    const plannedAnonymizeUpdates: Array<{
      row: CustomEntityStorage
      ref: PrivacyRecordRef
      nextDoc: Record<string, unknown>
    }> = []
    const plannedLegalReductionUpdates: Array<{
      row: CustomEntityStorage
      ref: PrivacyRecordRef
      nextDoc: Record<string, unknown>
    }> = []
    const legalReductionAttachmentCandidateRefs: PrivacyRecordRef[] = []

    const pushCoverageUnknown = (count: number, detailKey: string) => {
      blockers.push({
        table: 'custom_entities_storage',
        count: Math.max(1, count),
        reason: 'coverage_unknown',
        canFallbackAnonymize: false,
        detailKey,
      })
      breakdowns.push({
        table: 'custom_entities_storage',
        action: 'blocked',
        count: Math.max(1, count),
        reason: 'coverage_unknown',
      })
    }

    for (const group of groups) {
      const resolved = await resolveEffectiveCustomEntityPrivacyPolicy(tx, group.entityType, {
        tenantId: scope.tenantId,
        organizationId: group.organizationId,
      })

      if (resolved.invalidStoredPolicy) {
        pushCoverageUnknown(group.count, 'entities.privacy.customEntities.invalidPolicy')
        continue
      }

      const policy: CustomEntityPrivacyPolicy = resolved.policy

      if (policy.classification === 'unclassified') {
        pushCoverageUnknown(group.count, 'entities.privacy.customEntities.unclassified')
        continue
      }

      const defsByKey = await loadScopedActiveCustomFieldDefs(tx, group.entityType, {
        tenantId: scope.tenantId,
        organizationId: group.organizationId,
      })

      const validation = validateCustomEntityPrivacyPolicyAgainstDefs(policy, defsByKey)
      if (!validation.ok) {
        pushCoverageUnknown(group.count, 'entities.privacy.customEntities.invalidFieldRule')
        continue
      }

      if (policy.classification === 'no_personal_data') {
        continue
      }

      if (policy.classification === 'shared_or_work_product') {
        if (!policy.ownerSubjectKind || !policy.ownerFieldKey) {
          blockers.push({
            table: 'custom_entities_storage',
            count: group.count,
            reason: 'other_party',
            canFallbackAnonymize: false,
            detailKey: 'entities.privacy.customEntities.sharedUnlinked',
          })
          breakdowns.push({
            table: 'custom_entities_storage',
            action: 'blocked',
            count: group.count,
            reason: 'other_party',
          })
          continue
        }

        const matchingSubjects = targetSubjects.filter((s) => s.kind === policy.ownerSubjectKind)
        if (matchingSubjects.length === 0) continue

        const docFields = toDocumentFields(defsByKey)
        const ownerFieldKey = policy.ownerFieldKey
        const matchedCountBySubject = new Map<string, { subject: PrivacySubject; count: number }>()
        let undecryptableCount = 0

        await scanGroupRows(tx, scope, group, batchSize, async (row) => {
          const decryptedResult = await decryptRowDocument(
            row.doc,
            docFields,
            scope.tenantId,
            encryptionService,
            dekCache,
          )
          if (!decryptedResult.ok) {
            undecryptableCount += 1
            return
          }
          for (const candidate of matchingSubjects) {
            const match = evaluateOwnerMatch(decryptedResult.doc, ownerFieldKey, candidate.id)
            if (match.status === 'undecryptable') {
              undecryptableCount += 1
              return
            }
            if (match.status === 'matched' || match.status === 'mixed_party') {
              const key = `${candidate.kind}\0${candidate.id}`
              const bucket = matchedCountBySubject.get(key)
              if (bucket) bucket.count += 1
              else matchedCountBySubject.set(key, { subject: candidate, count: 1 })
              return
            }
          }
        }, lockRows)

        if (undecryptableCount > 0) {
          pushCoverageUnknown(undecryptableCount, 'entities.privacy.customEntities.undecryptable')
        }

        for (const { subject: matchedSubject, count: matchedCount } of matchedCountBySubject.values()) {
          if (effectiveMode === 'hard_delete' && !fallbackToAnonymize) {
            blockers.push({
              table: 'custom_entities_storage',
              count: matchedCount,
              reason: 'other_party',
              subject: matchedSubject,
              canFallbackAnonymize: true,
              requiresRootRef: matchedSubject,
              detailKey: 'entities.privacy.customEntities.sharedOrWorkProduct',
            })
            breakdowns.push({
              table: 'custom_entities_storage',
              action: 'blocked',
              count: matchedCount,
              reason: 'other_party',
            })
          } else {
            retained.push({
              table: 'custom_entities_storage',
              count: matchedCount,
              reason: 'other_party',
              retainedUntil: null,
              subject: matchedSubject,
              disposition: 'retained_personal_data',
              requiresRootRef: matchedSubject,
            })
            breakdowns.push({
              table: 'custom_entities_storage',
              action: 'retain',
              count: matchedCount,
              reason: 'other_party',
            })
          }
        }
        continue
      }

      if (policy.classification === 'legal_retention') {
        if (!policy.ownerSubjectKind || !policy.ownerFieldKey) {
          blockers.push({
            table: 'custom_entities_storage',
            count: group.count,
            reason: 'legal_retention',
            canFallbackAnonymize: false,
            detailKey: 'entities.privacy.customEntities.legalRetentionUnlinked',
          })
          breakdowns.push({
            table: 'custom_entities_storage',
            action: 'blocked',
            count: group.count,
            reason: 'legal_retention',
          })
          continue
        }

        const matchingSubjects = targetSubjects.filter((s) => s.kind === policy.ownerSubjectKind)
        if (matchingSubjects.length === 0) continue

        const docFields = toDocumentFields(defsByKey)
        const ownerFieldKey = policy.ownerFieldKey
        const ownerSubjectKind = policy.ownerSubjectKind
        const hasReductionAllowlist = Array.isArray(policy.retainedFieldKeys)
        let undecryptableCount = 0
        const mixedPartyBySubject = new Map<string, { subject: PrivacySubject; count: number }>()
        const matchedRowsBySubject = new Map<
          string,
          {
            subject: PrivacySubject
            rows: Array<{ row: CustomEntityStorage; decryptedDoc: Record<string, unknown>; retainedUntil: string | null }>
          }
        >()

        await scanGroupRows(tx, scope, group, batchSize, async (row) => {
          const decryptedResult = await decryptRowDocument(
            row.doc,
            docFields,
            scope.tenantId,
            encryptionService,
            dekCache,
          )
          if (!decryptedResult.ok) {
            undecryptableCount += 1
            return
          }
          for (const candidate of matchingSubjects) {
            const match = evaluateOwnerMatch(decryptedResult.doc, ownerFieldKey, candidate.id)
            if (match.status === 'undecryptable') {
              undecryptableCount += 1
              return
            }
            const key = `${candidate.kind}\0${candidate.id}`
            if (match.status === 'mixed_party') {
              const bucket = mixedPartyBySubject.get(key)
              if (bucket) bucket.count += 1
              else mixedPartyBySubject.set(key, { subject: candidate, count: 1 })
              return
            }
            if (match.status !== 'matched') continue

            if (hasMixedPartyFields(decryptedResult.doc, defsByKey, ownerSubjectKind, ownerFieldKey, candidate.id)) {
              const bucket = mixedPartyBySubject.get(key)
              if (bucket) bucket.count += 1
              else mixedPartyBySubject.set(key, { subject: candidate, count: 1 })
              return
            }

            let bucket = matchedRowsBySubject.get(key)
            if (!bucket) {
              bucket = { subject: candidate, rows: [] }
              matchedRowsBySubject.set(key, bucket)
            }
            bucket.rows.push({
              row,
              decryptedDoc: decryptedResult.doc,
              retainedUntil: computeRetainedUntilIso(row.createdAt, policy.retentionDays),
            })
            return
          }
        }, lockRows)

        if (undecryptableCount > 0) {
          pushCoverageUnknown(undecryptableCount, 'entities.privacy.customEntities.undecryptable')
        }
        for (const { subject: mixedSubject, count: mixedPartyCount } of mixedPartyBySubject.values()) {
          blockers.push({
            table: 'custom_entities_storage',
            count: mixedPartyCount,
            reason: 'other_party',
            subject: mixedSubject,
            canFallbackAnonymize: false,
            detailKey: 'entities.privacy.customEntities.mixedParty',
          })
          breakdowns.push({
            table: 'custom_entities_storage',
            action: 'blocked',
            count: mixedPartyCount,
            reason: 'other_party',
          })
        }

        for (const { subject: matchedSubject, rows: matchedRows } of matchedRowsBySubject.values()) {
          const maxRetainedUntil = matchedRows
            .map((entry) => entry.retainedUntil)
            .filter((value): value is string => typeof value === 'string')
            .sort((a, b) => b.localeCompare(a))[0] ?? null

          if (effectiveMode === 'hard_delete' && !fallbackToAnonymize) {
            blockers.push({
              table: 'custom_entities_storage',
              count: matchedRows.length,
              reason: 'legal_retention',
              subject: matchedSubject,
              retainedUntil: maxRetainedUntil,
              canFallbackAnonymize: true,
              requiresRootRef: matchedSubject,
              detailKey: 'entities.privacy.customEntities.legalRetention',
            })
            breakdowns.push({
              table: 'custom_entities_storage',
              action: 'blocked',
              count: matchedRows.length,
              reason: 'legal_retention',
            })
          } else {
            for (const entry of matchedRows) {
              if (hasReductionAllowlist) {
                const ref: PrivacyRecordRef = {
                  entityType: entry.row.entityType,
                  recordId: entry.row.entityId,
                  organizationId: entry.row.organizationId ?? null,
                }
                legalReductionAttachmentCandidateRefs.push(ref)
                const rawDoc = entry.row.doc && typeof entry.row.doc === 'object' && !Array.isArray(entry.row.doc)
                  ? (entry.row.doc as Record<string, unknown>)
                  : {}
                const reduced = buildLegallyReducedDoc(
                  entry.row.entityId,
                  rawDoc,
                  entry.decryptedDoc,
                  ownerFieldKey,
                  policy.retainedFieldKeys ?? [],
                )
                if (reduced.changed) {
                  plannedLegalReductionUpdates.push({
                    row: entry.row,
                    ref,
                    nextDoc: reduced.nextDoc,
                  })
                }
              }
              retained.push({
                table: 'custom_entities_storage',
                count: 1,
                reason: 'legal_retention',
                retainedUntil: entry.retainedUntil,
                subject: matchedSubject,
                disposition: 'retained_personal_data',
                requiresRootRef: matchedSubject,
              })
              breakdowns.push({
                table: 'custom_entities_storage',
                action: 'retain',
                count: 1,
                reason: 'legal_retention',
              })
            }
          }
        }
        continue
      }

      // classification === 'subject_owned'
      if (!policy.ownerSubjectKind || !policy.ownerFieldKey || !policy.eraseMode) {
        continue
      }
      const matchingSubjects = targetSubjects.filter((s) => s.kind === policy.ownerSubjectKind)
      if (matchingSubjects.length === 0) {
        continue
      }

      const docFields = toDocumentFields(defsByKey)
      const ownerFieldKey = policy.ownerFieldKey
      const ownerSubjectKind = policy.ownerSubjectKind
      let undecryptableCount = 0
      const mixedPartyBySubject = new Map<string, { subject: PrivacySubject; count: number }>()
      const strictAnonymizeBySubject = new Map<string, { subject: PrivacySubject; count: number }>()

      await scanGroupRows(tx, scope, group, batchSize, async (row) => {
        const decryptedResult = await decryptRowDocument(
          row.doc,
          docFields,
          scope.tenantId,
          encryptionService,
          dekCache,
        )
        if (!decryptedResult.ok) {
          undecryptableCount += 1
          return
        }
        for (const candidate of matchingSubjects) {
          const match = evaluateOwnerMatch(decryptedResult.doc, ownerFieldKey, candidate.id)
          if (match.status === 'undecryptable') {
            undecryptableCount += 1
            return
          }
          const key = `${candidate.kind}\0${candidate.id}`
          if (match.status === 'mixed_party') {
            const bucket = mixedPartyBySubject.get(key)
            if (bucket) bucket.count += 1
            else mixedPartyBySubject.set(key, { subject: candidate, count: 1 })
            return
          }
          if (match.status !== 'matched') continue

          if (hasMixedPartyFields(decryptedResult.doc, defsByKey, ownerSubjectKind, ownerFieldKey, candidate.id)) {
            const bucket = mixedPartyBySubject.get(key)
            if (bucket) bucket.count += 1
            else mixedPartyBySubject.set(key, { subject: candidate, count: 1 })
            return
          }

          const ref: PrivacyRecordRef = {
            entityType: row.entityType,
            recordId: row.entityId,
            organizationId: row.organizationId ?? null,
          }

          if (policy.eraseMode === 'hard_delete') {
            plannedDeletes.push({ row, ref })
            return
          }

          // policy.eraseMode === 'anonymize'
          if (effectiveMode === 'hard_delete' && !fallbackToAnonymize) {
            const bucket = strictAnonymizeBySubject.get(key)
            if (bucket) bucket.count += 1
            else strictAnonymizeBySubject.set(key, { subject: candidate, count: 1 })
            return
          }

          const nextDoc = buildAnonymizedDoc(row.entityId, decryptedResult.doc, policy.retainedFieldKeys ?? [])
          plannedAnonymizeUpdates.push({ row, ref, nextDoc })
          return
        }
      }, lockRows)

      if (undecryptableCount > 0) {
        pushCoverageUnknown(undecryptableCount, 'entities.privacy.customEntities.undecryptable')
      }
      for (const { subject: mixedSubject, count: mixedPartyCount } of mixedPartyBySubject.values()) {
        blockers.push({
          table: 'custom_entities_storage',
          count: mixedPartyCount,
          reason: 'other_party',
          subject: mixedSubject,
          canFallbackAnonymize: false,
          detailKey: 'entities.privacy.customEntities.mixedParty',
        })
        breakdowns.push({
          table: 'custom_entities_storage',
          action: 'blocked',
          count: mixedPartyCount,
          reason: 'other_party',
        })
      }
      for (const { subject: strictSubject, count: strictAnonymizeOnlyCount } of strictAnonymizeBySubject.values()) {
        blockers.push({
          table: 'custom_entities_storage',
          count: strictAnonymizeOnlyCount,
          reason: 'handler_unsupported',
          subject: strictSubject,
          canFallbackAnonymize: true,
          detailKey: 'entities.privacy.customEntities.anonymizeOnly',
        })
        breakdowns.push({
          table: 'custom_entities_storage',
          action: 'blocked',
          count: strictAnonymizeOnlyCount,
          reason: 'handler_unsupported',
        })
      }
    }

    const mergedRetained = mergeRetainedEntries(retained)

    // Never mutate anything if ANY blocker is present!
    if (blockers.length > 0) {
      return {
        deleted: 0,
        anonymized: 0,
        retained: mergedRetained,
        touched: [],
        filesToDelete: [],
        deletedRefs: [],
        anonymizedRefs: [],
        blockers,
        tableBreakdown: mergeBreakdownEntries(breakdowns),
      }
    }

    const refKey = (ref: PrivacyRecordRef) =>
      `${ref.entityType}\0${ref.recordId}\0${ref.organizationId ?? ''}`
    const deletedRefs = plannedDeletes.map((entry) => entry.ref)
    const deletedKeys = new Set(deletedRefs.map(refKey))
    const anonymizedMap = new Map<string, PrivacyRecordRef>()
    for (const ref of [
      ...plannedAnonymizeUpdates.map((entry) => entry.ref),
      ...plannedLegalReductionUpdates.map((entry) => entry.ref),
    ]) {
      anonymizedMap.set(refKey(ref), ref)
    }
    const touchedMap = new Map<string, PrivacyRecordRef>()
    for (const ref of [...deletedRefs, ...anonymizedMap.values()]) {
      touchedMap.set(refKey(ref), ref)
    }

    // Authoritatively resolve owned attachments from attachmentService by (entityType, recordId, organizationId)
    // instead of trusting raw UUIDs in custom_entities_storage.doc.
    const attachmentOwnerCandidates: PrivacyRecordRef[] = [
      ...deletedRefs,
      ...plannedAnonymizeUpdates.map((entry) => entry.ref),
      ...legalReductionAttachmentCandidateRefs,
    ]
    if (attachmentOwnerCandidates.length > 0 && attachmentService?.listByRecordRefs) {
      // Group candidates by organizationId so listByRecordRefs enforces per-org isolation
      // and returned items only match candidates belonging to that exact organization scope.
      const candidatesByOrg = new Map<string | null, Map<string, PrivacyRecordRef>>()
      for (const ref of attachmentOwnerCandidates) {
        const refOrg = ref.organizationId ?? null
        let orgCandidates = candidatesByOrg.get(refOrg)
        if (!orgCandidates) {
          orgCandidates = new Map<string, PrivacyRecordRef>()
          candidatesByOrg.set(refOrg, orgCandidates)
        }
        orgCandidates.set(`${ref.entityType}\0${ref.recordId}`, ref)
      }
      for (const [orgId, orgCandidates] of candidatesByOrg.entries()) {
        const ownedAttachments = await attachmentService.listByRecordRefs(scope, Array.from(orgCandidates.values()))
        for (const item of ownedAttachments) {
          const matchedRef = orgCandidates.get(`${item.entityId}\0${item.recordId}`)
          if (!matchedRef) continue
          if (item.organizationId !== undefined) {
            if (orgId === null && item.organizationId !== null) continue
            if (orgId !== null && item.organizationId !== null && item.organizationId !== orgId) continue
          }
          filesToDeleteSet.add(item.attachmentId)
          const key = refKey(matchedRef)
          touchedMap.set(key, matchedRef)
          if (!deletedKeys.has(key) && !anonymizedMap.has(key)) {
            anonymizedMap.set(key, matchedRef)
          }
        }
      }
    }

    const anonymizedRefs = Array.from(anonymizedMap.values())
    const touched = Array.from(touchedMap.values())
    const filesToDelete = Array.from(filesToDeleteSet).sort((a, b) => a.localeCompare(b))

    if (plannedDeletes.length > 0) {
      breakdowns.push({
        table: 'custom_entities_storage',
        action: 'delete',
        count: plannedDeletes.length,
      })
    }
    if (plannedAnonymizeUpdates.length > 0) {
      breakdowns.push({
        table: 'custom_entities_storage',
        action: 'anonymize',
        count: plannedAnonymizeUpdates.length,
      })
    }

    if (opts.dryRun) {
      return {
        deleted: plannedDeletes.length,
        anonymized: plannedAnonymizeUpdates.length,
        retained: mergedRetained,
        touched,
        filesToDelete,
        deletedRefs,
        anonymizedRefs,
        blockers: [],
        tableBreakdown: mergeBreakdownEntries(breakdowns),
      }
    }

    const now = nowFn()

    for (const entry of plannedDeletes) {
      const deletedRows = await tx.nativeDelete(CustomEntityStorage, {
        id: entry.row.id,
        tenantId: scope.tenantId,
        organizationId: entry.row.organizationId ?? null,
      } as any)
      if (typeof deletedRows === 'number' && deletedRows !== 1) {
        throw new Error('[internal] Custom entity record changed concurrently during privacy erasure')
      }
    }

    for (const update of [...plannedAnonymizeUpdates, ...plannedLegalReductionUpdates]) {
      const updatedRows = await tx.nativeUpdate(
        CustomEntityStorage,
        {
          id: update.row.id,
          tenantId: scope.tenantId,
          organizationId: update.row.organizationId ?? null,
        } as any,
        {
          doc: update.nextDoc,
          anonymizedAt: now,
          updatedAt: now,
        } as any,
      )
      if (typeof updatedRows === 'number' && updatedRows !== 1) {
        throw new Error('[internal] Custom entity record changed concurrently during privacy erasure')
      }
    }

    return {
      deleted: plannedDeletes.length,
      anonymized: plannedAnonymizeUpdates.length,
      retained: mergedRetained,
      touched,
      filesToDelete,
      deletedRefs,
      anonymizedRefs,
      blockers: [],
      tableBreakdown: mergeBreakdownEntries(breakdowns),
      pending: null,
    }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const { count } = await collectExportableRecords(request, 'count')
      return {
        sections: count > 0 ? [{ key: 'custom_entity_records', records: count }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const { records } = await collectExportableRecords(request, 'export')
      return {
        sections: records.length > 0 ? [{ key: 'custom_entity_records', records }] : [],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      const result = withReceipt
        ? await withReceipt('erase', (tx) => runEraseInEm(tx, request, opts, true))
        : !opts.dryRun && typeof em.transactional === 'function'
          ? await em.transactional((tx) => runEraseInEm(tx, request, opts, true))
          : await runEraseInEm(em, request, opts, false)

      if (!opts.dryRun && cache && typeof cache.deleteByTags === 'function' && result.touched.length > 0) {
        const tenantId = request.scope.tenantId
        const tags = new Set<string>()
        for (const ref of result.touched) {
          const refOrgIds = new Set<string | null>([null])
          if (request.scope.organizationId) {
            refOrgIds.add(request.scope.organizationId)
          }
          if (ref.organizationId) {
            refOrgIds.add(ref.organizationId)
          }
          const orgList = Array.from(refOrgIds)
          for (const resource of expandResourceAliases(ref.entityType)) {
            if (ref.recordId) {
              tags.add(buildRecordTag(resource, tenantId, ref.recordId))
            }
            for (const tag of buildCollectionTags(resource, tenantId, orgList)) {
              tags.add(tag)
            }
          }
        }
        if (tags.size > 0) {
          try {
            await runWithCacheTenant(tenantId, () => cache.deleteByTags!(Array.from(tags)))
          } catch {
            // Cache invalidation is fail-soft after DB commit
          }
        }
      }

      return result
    },
  }
}
