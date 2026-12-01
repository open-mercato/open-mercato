import { createLogger } from '../logger'
import { isTenantDataEncryptionEnabled } from '../encryption/toggles'
import type { EntityId } from '../../modules/entities'
import type { partitionFilters, ResolvedJoin } from './join-utils'

const logger = createLogger('shared').child({ component: 'query' })

/**
 * Minimal slice of `TenantDataEncryptionService` needed to decide whether a
 * text filter targets an encrypted column.
 */
export type CiphertextWarningEncryptionService = {
  getEncryptedFieldNames?: (
    entityId: EntityId,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<readonly string[]>
  getEncryptedFieldNamesBatch?: (
    entityIds: readonly EntityId[],
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<ReadonlyMap<string, readonly string[]>>
  isEnabled?: () => boolean
} | null | undefined

export type CiphertextLikeFallbackReason =
  | 'no-indexable-tokens'
  | 'no-search-tokens'
  | 'search-disabled'
  | 'raw-orm-filter'

export type CiphertextSearchWarning = {
  entity: string
  field: string
  reason: CiphertextLikeFallbackReason
  hint: string
}

type CiphertextWarningReason = CiphertextLikeFallbackReason | 'equality-on-ciphertext'

const REASON_HINTS: Record<CiphertextWarningReason, string> = {
  'search-disabled':
    'OM_SEARCH_ENABLED is off, so the filter runs as ILIKE against ciphertext and matches nothing.',
  'no-indexable-tokens':
    'The filter value produced no search tokens, so it runs as ILIKE against ciphertext and matches nothing. Use at least OM_SEARCH_MIN_LEN indexable characters, or filter on the deterministic hash column.',
  'no-search-tokens':
    'No search_tokens exist for this entity and scope, so the filter runs as ILIKE against ciphertext and matches nothing. Index the entity through query_index and reindex, or filter on the deterministic hash column.',
  'raw-orm-filter':
    'This filter bypasses the query engine, so it runs as ILIKE against ciphertext and matches nothing. Resolve ids through findEntityIdsBySearchTokens (@open-mercato/shared/lib/search/tokenLookup), filter on the deterministic hash column, or compare in memory after decryption.',
  'equality-on-ciphertext':
    'Equality and membership predicates on randomized ciphertext cannot reliably compare plaintext values. Filter on the deterministic hash column if configured, or compare in memory after decryption.',
}

// One warning per comparison family, entity, tenant and field per process.
const WARN_CACHE_CAP = 5000
const warned = new Set<string>()

export const normalizeColumnName = (value: string): string =>
  value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()

/** Test seam: the warn-once cache is process-global by design. */
export function resetCiphertextLikeWarnCache(): void {
  warned.clear()
}

type CiphertextFilterTarget = {
  entity: string
  fields: readonly string[]
  tenantId: string | null
  service: CiphertextWarningEncryptionService
}

/**
 * Warn when a `like`/`ilike` filter is about to run against a column that an
 * encryption map covers while the token index is unavailable.
 *
 * Without this the query degrades silently: the predicate compares a plaintext
 * pattern against ciphertext, matches nothing, and the endpoint returns an
 * empty page that is indistinguishable from a genuine no-result. Issue #2990.
 *
 * Never throws and never blocks the query — a failure here is logged at debug
 * level and the caller proceeds unchanged.
 */
export async function warnOnCiphertextLikeFallback(params: CiphertextFilterTarget & {
  reason: CiphertextLikeFallbackReason
  onDiagnostic?: (warning: CiphertextSearchWarning) => void
}): Promise<void> {
  await warnOnCiphertextFields(params)
}

/** @internal */
export function isCiphertextEqualityComparison(op: string, value: unknown): boolean {
  if (op === 'eq' || op === 'ne') return value != null
  if (op !== 'in' && op !== 'nin') return false
  return Array.isArray(value) ? value.some((item) => item != null) : value != null
}

/** @internal */
export async function warnOnCiphertextEqualityFilter(params: CiphertextFilterTarget): Promise<void> {
  if (process.env.NODE_ENV === 'production') return
  await warnOnCiphertextFields({ ...params, reason: 'equality-on-ciphertext' })
}

/** @internal */
export async function warnOnQueryCiphertextEqualityFilters(params: ReturnType<typeof partitionFilters> & {
  entity: string
  tenantId: string | null
  joinMap: ReadonlyMap<string, ResolvedJoin>
  getService: () => CiphertextWarningEncryptionService
}): Promise<void> {
  if (process.env.NODE_ENV === 'production') return
  const { entity, tenantId, baseFilters, joinFilters, groupedJoinFilters, joinMap } = params
  const fieldsByEntity = new Map<string, string[]>()
  const baseFields = baseFilters
    .filter(({ op, value }) => isCiphertextEqualityComparison(op, value))
    .map(({ field }) => field)
  if (baseFields.length) fieldsByEntity.set(entity, baseFields)

  for (const filtersByAlias of [joinFilters, ...groupedJoinFilters.values()]) {
    for (const [alias, filters] of filtersByAlias) {
      const joinedEntity = joinMap.get(alias)?.entityId
      if (!joinedEntity) continue
      for (const { column, op, value } of filters) {
        if (!isCiphertextEqualityComparison(op, value)) continue
        const fields = fieldsByEntity.get(joinedEntity) ?? []
        fields.push(column)
        fieldsByEntity.set(joinedEntity, fields)
      }
    }
  }
  if (!fieldsByEntity.size) return

  for (const [targetEntity, fields] of fieldsByEntity) {
    const candidates = fields.filter((field) => !field.startsWith('cf:') && !field.startsWith('l10n:'))
      .map(normalizeColumnName)
      .filter((field) => field.length > 0 && !warned.has(`equality|${targetEntity}|${tenantId ?? 'null'}|${field}`))
    if (candidates.length) fieldsByEntity.set(targetEntity, candidates)
    else fieldsByEntity.delete(targetEntity)
  }
  if (!fieldsByEntity.size || !isTenantDataEncryptionEnabled()) return
  const service = params.getService()
  if (fieldsByEntity.size > 1 && typeof service?.getEncryptedFieldNamesBatch !== 'function') return
  let diagnosticService = service
  if (service?.getEncryptedFieldNamesBatch) {
    const getBatch = service.getEncryptedFieldNamesBatch.bind(service)
    const entityIds = [...fieldsByEntity.keys()]
    let encryptedFields: ReturnType<typeof getBatch> | undefined
    diagnosticService = {
      getEncryptedFieldNames: async (entityId) => {
        encryptedFields ??= getBatch(entityIds, tenantId, null, { ignoreRuntimeHealth: true })
        return (await encryptedFields).get(entityId) ?? []
      },
    }
  }
  for (const [targetEntity, fields] of fieldsByEntity) {
    await warnOnCiphertextEqualityFilter({ entity: targetEntity, fields, tenantId, service: diagnosticService })
  }
}

async function warnOnCiphertextFields(params: CiphertextFilterTarget & {
  reason: CiphertextWarningReason
  onDiagnostic?: (warning: CiphertextSearchWarning) => void
}): Promise<void> {
  const { entity, tenantId, reason, service } = params
  const equality = reason === 'equality-on-ciphertext'
  const warnKey = (field: string) => `${equality ? 'equality' : 'text'}|${entity}|${tenantId ?? 'null'}|${field}`

  const onDiagnostic = process.env.NODE_ENV !== 'production' ? params.onDiagnostic : undefined
  const candidates = [...new Set(params.fields
    .filter((field) => typeof field === 'string' && !field.startsWith('cf:') && (!equality || !field.startsWith('l10n:')))
    .map((field) => normalizeColumnName(field))
    .filter((field) => field.length > 0 && (onDiagnostic || !warned.has(warnKey(field)))))]
  if (!candidates.length) return

  try {
    if (!service || (equality ? !isTenantDataEncryptionEnabled() : service.isEnabled?.() === false)) return
    if (typeof service.getEncryptedFieldNames !== 'function') return
    // `organizationId: null` resolves the global map plus every per-organization
    // override, so a field encrypted for any organization is reported.
    const encryptedFields = equality && service.getEncryptedFieldNamesBatch
      ? (await service.getEncryptedFieldNamesBatch([entity], tenantId, null, { ignoreRuntimeHealth: true })).get(entity) ?? []
      : await (equality
        ? service.getEncryptedFieldNames(entity, tenantId, null, { ignoreRuntimeHealth: true })
        : service.getEncryptedFieldNames(entity, tenantId, null))
    const encrypted = new Set(encryptedFields.map((field) => normalizeColumnName(String(field))))
    for (const field of candidates) {
      if (!encrypted.has(field)) continue
      const hint = REASON_HINTS[reason]
      if (reason !== 'equality-on-ciphertext') onDiagnostic?.({ entity, field, reason, hint })
      const key = warnKey(field)
      if (warned.has(key)) continue
      if (warned.size >= WARN_CACHE_CAP) warned.clear()
      warned.add(key)
      logger.warn(
        equality ? 'Equality filter compares against an encrypted column' : 'Text search filter cannot match an encrypted column',
        { entity, field, reason, hint },
      )
    }
  } catch (err) {
    logger.debug('Ciphertext search warning check failed', {
      entity,
      ...(equality ? {} : { err: err instanceof Error ? err.message : String(err) }),
    })
  }
}
