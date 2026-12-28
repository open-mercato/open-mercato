import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { isQueryIndexEntityExcluded } from './entity-exclusions'
import { type Kysely, sql } from 'kysely'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import {
  buildCustomFieldDefinitionIndexFromRows,
  normalizeDefinitionKey,
  selectDefinitionForRecord,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import {
  buildIndexDocument,
  doesCustomerProfileParentMatchScope,
  filterIndexDocumentForStorage,
  isCustomerProfileEntityType,
  markCustomerProfileParentVerifiedActive,
  omitCustomerLookupHashes,
  readCustomerProfileScope,
  rebuildAggregateSearchField,
  type IndexCustomFieldValue,
} from './document'
import {
  replaceSearchTokensForBatch,
  deleteSearchTokensForRecord,
  isSearchDebugEnabled,
  resolveEncryptedFieldsForTokenPolicy,
  type EncryptionFieldNameLookup,
} from './search-tokens'
import type { SearchTokenKeyDeps } from '@open-mercato/shared/lib/search/tokenKey'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { applyIndexDocEnrichers, type IndexDocEnrichmentTarget } from './doc-enrichers'
import { passesSearchTokenIndexGates, resolveSearchTokenIndexGates } from './search-entity-policy'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { isAddressCustomFieldHost } from '@open-mercato/core/modules/entities/lib/addressCustomFieldPolicy'

const logger = createLogger('query_index').child({ component: 'reindex-batch' })

/**
 * Cap on how many per-row failures a single batch persists to `indexer_error_logs`.
 * Under a systemic failure (pool exhausted, disk full, KMS down) every row fails, and
 * writing one error row per record would hammer the database that is already failing.
 * The count of suppressed failures still reaches the caller via `failedRecordIds`.
 */
const MAX_RECORDED_ROW_ERRORS_PER_BATCH = 50

export type AnyRow = Record<string, any> & { id: string | number }

export type ScopeOverrides = {
  orgId?: string
  tenantId?: string
}

/**
 * What a batch actually wrote, as opposed to what it was asked to write. Callers MUST
 * reconcile `written` against `attempted` — a batch that loses rows and reports success
 * is how records go permanently missing from the index (issue GSM-266).
 */
export type UpsertIndexBatchResult = {
  attempted: number
  written: number
  failedRecordIds: string[]
  searchTokenFailures: number
}

export class QueryIndexBatchWriteError extends Error {
  readonly entityType: string
  readonly attempted: number
  readonly written: number
  readonly failedRecordIds: string[]

  constructor(entityType: string, result: UpsertIndexBatchResult) {
    const preview = result.failedRecordIds.slice(0, 10)
    const suffix = result.failedRecordIds.length > preview.length ? ', ...' : ''
    super(
      `[internal] Query index write incomplete for ${entityType}: wrote ${result.written} of ${result.attempted} records` +
        (preview.length ? ` (failed: ${preview.join(', ')}${suffix})` : ''),
    )
    this.name = 'QueryIndexBatchWriteError'
    this.entityType = entityType
    this.attempted = result.attempted
    this.written = result.written
    this.failedRecordIds = result.failedRecordIds
  }
}

export function assertIndexBatchWritesLanded(entityType: string, result: UpsertIndexBatchResult): void {
  if (result.written >= result.attempted && result.failedRecordIds.length === 0) return
  throw new QueryIndexBatchWriteError(entityType, result)
}

export function createEmptyUpsertIndexBatchResult(): UpsertIndexBatchResult {
  return { attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 }
}

export function mergeUpsertIndexBatchResults(
  target: UpsertIndexBatchResult,
  addition: UpsertIndexBatchResult,
): UpsertIndexBatchResult {
  target.attempted += addition.attempted
  target.written += addition.written
  target.searchTokenFailures += addition.searchTokenFailures
  target.failedRecordIds.push(...addition.failedRecordIds)
  return target
}

type CustomFieldRow = {
  record_id: string
  field_key: string
  value_text: string | null
  value_multiline: string | null
  value_int: number | null
  value_float: number | null
  value_bool: boolean | null
  organization_id: string | null
  tenant_id: string | null
}

export type IndexBatchOptions = {
  deriveOrganizationId?: (row: AnyRow) => string | null | undefined
  encryptDoc?: (
    entityType: string,
    doc: Record<string, unknown>,
    scope: { organizationId: string | null; tenantId: string | null },
  ) => Promise<Record<string, unknown> | null | undefined>
  decryptDoc?: (
    entityType: string,
    doc: Record<string, unknown>,
    scope: { organizationId: string | null; tenantId: string | null },
  ) => Promise<Record<string, unknown> | null | undefined>
  /** Optional encryption service for resolving runtime `encryption_maps` when applying token field policy. */
  encryptionService?: EncryptionFieldNameLookup
  /** Optional key resolution dependencies for compact search-token HMAC hashing. */
  keyDeps?: SearchTokenKeyDeps
  /** Query engine handed to the entity's `shouldIndex` gates before its search tokens are written. */
  searchTokenGateQueryEngine?: QueryEngine
  /**
   * Whether the token writer must skip ciphertext-shaped fields, evaluated per row straight after
   * that row's `decryptDoc`, so a Vault that recovers mid-batch cannot clear the guard for rows
   * decrypted while it was down. Pass `() => resolveCiphertextGuard(encryption, status)` with the
   * service `decryptDoc` uses and the decrypt status of the row `decryptDoc` just handled. A row
   * whose `decryptDoc` throws is always guarded.
   */
  ciphertextGuard?: () => boolean
}

function normalizeId(value: unknown): string {
  return String(value)
}

function normalizeScopedValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  return String(value)
}

type IndexRowPayload = {
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  doc: Record<string, unknown>
  tokenDoc: Record<string, unknown>
  guardCiphertext?: boolean
  index_version: number
}

async function updateIndexRow(db: Kysely<any>, payload: IndexRowPayload): Promise<number> {
  let updateQuery = db
    .updateTable('entity_indexes' as any)
    .set({
      doc: sql`${JSON.stringify(payload.doc)}::jsonb`,
      index_version: payload.index_version,
      organization_id: payload.organization_id ?? null,
      tenant_id: payload.tenant_id ?? null,
      updated_at: sql`now()`,
      deleted_at: null,
    } as any)
    .where('entity_type' as any, '=', payload.entity_type)
    .where('entity_id' as any, '=', payload.entity_id)
  updateQuery = payload.organization_id == null
    ? updateQuery.where('organization_id' as any, 'is', null as any)
    : updateQuery.where('organization_id' as any, '=', payload.organization_id)
  const result = await updateQuery.executeTakeFirst() as { numUpdatedRows?: bigint | number } | undefined
  return Number(result?.numUpdatedRows ?? 0)
}

export async function upsertIndexBatch(
  db: Kysely<any>,
  entityType: string,
  rows: AnyRow[],
  scope: ScopeOverrides,
  options: IndexBatchOptions = {},
): Promise<UpsertIndexBatchResult> {
  if (!rows.length || isQueryIndexEntityExcluded(entityType) || isReservedSystemEntityType(entityType)) return createEmptyUpsertIndexBatchResult()
  const recordIds = rows.map((row) => normalizeId(row.id))

  const failedRecordIds: string[] = []
  let searchTokenFailures = 0
  let recordedRowErrors = 0

  const recordRowFailure = async (
    recordId: string,
    error: unknown,
    handler: string,
    rowScope: { organizationId: string | null; tenantId: string | null },
  ): Promise<void> => {
    failedRecordIds.push(recordId)
    if (recordedRowErrors >= MAX_RECORDED_ROW_ERRORS_PER_BATCH) return
    recordedRowErrors += 1
    await recordIndexerError(
      { db },
      {
        source: 'query_index',
        handler,
        error,
        entityType,
        recordId,
        tenantId: rowScope.tenantId,
        organizationId: rowScope.organizationId,
      },
    ).catch(() => undefined)
  }

  const shouldMergeCustomerEntity = isCustomerProfileEntityType(entityType)

  let customerEntitiesById: Map<string, AnyRow> | null = null
  if (shouldMergeCustomerEntity) {
    const entityIds = Array.from(
      new Set(
        rows
          .map((row) => (row as AnyRow).entity_id || (row as AnyRow).entityId)
          .filter((value): value is string | number => value !== undefined && value !== null && `${value}` !== '')
          .map((value) => normalizeId(value)),
      ),
    )
    const batchProfileTenantIds = Array.from(
      new Set(
        rows
          .map((row) => readCustomerProfileScope(row as AnyRow).tenantId)
          .filter((value): value is string => value !== null),
      ),
    )
    const batchProfileOrgIds = Array.from(
      new Set(
        rows
          .map((row) => readCustomerProfileScope(row as AnyRow).organizationId)
          .filter((value): value is string => value !== null),
      ),
    )
    if (entityIds.length && batchProfileTenantIds.length && batchProfileOrgIds.length) {
      const entityRows = await db
        .selectFrom('customer_entities' as any)
        .selectAll()
        .where('id' as any, 'in', entityIds)
        .where('tenant_id' as any, 'in', batchProfileTenantIds)
        .where('organization_id' as any, 'in', batchProfileOrgIds)
        .execute() as AnyRow[]
      customerEntitiesById = new Map(entityRows.map((row) => [normalizeId(row.id), row]))
    }
  }

  const customFieldRows = isAddressCustomFieldHost(entityType) ? [] : await db
    .selectFrom('custom_field_values' as any)
    .select([
      'record_id' as any,
      'field_key' as any,
      'value_text' as any,
      'value_multiline' as any,
      'value_int' as any,
      'value_float' as any,
      'value_bool' as any,
      'organization_id' as any,
      'tenant_id' as any,
    ])
    .where('entity_id' as any, '=', entityType)
    .where('record_id' as any, 'in', recordIds)
    .execute() as CustomFieldRow[]

  const customFieldMap = new Map<string, CustomFieldRow[]>()
  const cfFieldKeysSet = new Set<string>()
  const recordMultilineCfKeys = new Map<string, Set<string>>()
  for (const fieldRow of customFieldRows) {
    const key = normalizeId(fieldRow.record_id)
    const bucket = customFieldMap.get(key)
    if (bucket) bucket.push(fieldRow)
    else customFieldMap.set(key, [fieldRow])
    if (fieldRow.field_key) cfFieldKeysSet.add(fieldRow.field_key)
    if (fieldRow.value_multiline != null && fieldRow.value_multiline !== '') {
      let multiSet = recordMultilineCfKeys.get(key)
      if (!multiSet) {
        multiSet = new Set<string>()
        recordMultilineCfKeys.set(key, multiSet)
      }
      multiSet.add(`cf:${String(fieldRow.field_key).toLowerCase()}`)
    }
  }

  const debugEnabled = isSearchDebugEnabled()
  const searchConfig = resolveSearchConfig()

  let cfDefinitionIndex: ReturnType<typeof buildCustomFieldDefinitionIndexFromRows> | null = null
  let cfDefinitionLookupFailed = false
  if (searchConfig.enabled && cfFieldKeysSet.size > 0) {
    try {
      const batchTenantIds = Array.from(new Set(
        [
          ...rows.map((row) => normalizeScopedValue((row as AnyRow).tenant_id)),
          normalizeScopedValue(scope.tenantId),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ))
      const batchOrgIds = Array.from(new Set(
        [
          normalizeScopedValue(scope.orgId),
          ...rows.flatMap((row) => [
            options?.deriveOrganizationId ? normalizeScopedValue(options.deriveOrganizationId(row)) : undefined,
            normalizeScopedValue((row as AnyRow).organization_id),
          ]),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ))
      let defQuery = db
        .selectFrom('custom_field_defs' as any)
        .select([
          'key' as any,
          'kind' as any,
          'config_json' as any,
          'organization_id' as any,
          'tenant_id' as any,
          'deleted_at' as any,
          'updated_at' as any,
        ])
        .where('entity_id' as any, '=', entityType)
        .where('key' as any, 'in', Array.from(cfFieldKeysSet))
        .where('is_active' as any, '=', true)
        .where('deleted_at' as any, 'is', null)
      if (batchOrgIds.length > 0) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('organization_id', 'in', batchOrgIds),
          eb('organization_id', 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('organization_id' as any, 'is', null)
      }
      if (batchTenantIds.length > 0) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('tenant_id', 'in', batchTenantIds),
          eb('tenant_id', 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('tenant_id' as any, 'is', null)
      }
      const defRows = await defQuery.execute() as Array<Record<string, any>>
      cfDefinitionIndex = buildCustomFieldDefinitionIndexFromRows(
        defRows.map((row): CustomFieldDefinitionRow => ({
          key: String(row.key ?? ''),
          entityId: entityType,
          kind: typeof row.kind === 'string' ? row.kind : null,
          configJson: row.config_json,
          organizationId: row.organization_id ?? null,
          tenantId: row.tenant_id ?? null,
          deletedAt: row.deleted_at ?? null,
          updatedAt: row.updated_at ?? null,
        })),
        { organizationIds: batchOrgIds },
      )
    } catch (cfDefError) {
      cfDefinitionLookupFailed = true
      logger.warn('Failed to load custom_field_defs for batch search-token policy; failing closed', {
        entityType,
        err: cfDefError,
      })
      try {
        reportTelemetryError(cfDefError, {
          module: 'query_index',
          code: 'query_index.custom_field_defs_lookup_failed',
          attributes: { entityType },
        })
      } catch {
        // Telemetry failures must not break fail-closed custom_field_defs handling.
      }
    }
  }

  const basePayloads: IndexRowPayload[] = []

  const builtDocs: IndexDocEnrichmentTarget[] = []
  const verifiedActiveProfileParentIds = new Set<string>()
  for (const row of rows) {
    const recordId = normalizeId(row.id)
    const baseOrg = normalizeScopedValue((row as AnyRow).organization_id)
    const baseTenant = normalizeScopedValue((row as AnyRow).tenant_id)
    const derivedOrg = options?.deriveOrganizationId
      ? normalizeScopedValue(options.deriveOrganizationId(row))
      : undefined
    const scopeOrg =
      scope.orgId !== undefined
        ? scope.orgId
        : derivedOrg !== undefined
          ? derivedOrg
          : baseOrg
    const scopeTenant = scope.tenantId !== undefined ? scope.tenantId : baseTenant
    const inputRows = customFieldMap.get(recordId) ?? []
    const values: IndexCustomFieldValue[] = inputRows.map((fieldRow) => ({
      key: fieldRow.field_key,
      value:
        fieldRow.value_bool ??
        fieldRow.value_int ??
        fieldRow.value_float ??
        fieldRow.value_text ??
        fieldRow.value_multiline ??
        null,
      organizationId: normalizeScopedValue(fieldRow.organization_id),
      tenantId: normalizeScopedValue(fieldRow.tenant_id),
    }))
    const mergedRow = (() => {
      if (!shouldMergeCustomerEntity || !customerEntitiesById) return row
      const entityId = (row as AnyRow).entity_id || (row as AnyRow).entityId
      if (!entityId) return row
      const entityRow = customerEntitiesById.get(normalizeId(entityId))
      if (!entityRow || !doesCustomerProfileParentMatchScope(row as AnyRow, entityRow)) return row
      if (entityRow.deleted_at == null) {
        verifiedActiveProfileParentIds.add(recordId)
      }
      return { ...entityRow, ...row }
    })()
    builtDocs.push({
      recordId,
      doc: buildIndexDocument(
        mergedRow,
        values,
        {
          organizationId: scopeOrg ?? null,
          tenantId: scopeTenant ?? null,
        },
        { entityType, config: searchConfig },
      ),
      tenantId: scopeTenant ?? null,
      organizationId: scopeOrg ?? null,
    })
  }

  await applyIndexDocEnrichers(db, entityType, builtDocs)

  for (const built of builtDocs) {
    const recordId = built.recordId
    const scopeOrg = built.organizationId
    const scopeTenant = built.tenantId
    let doc = omitCustomerLookupHashes(built.doc, entityType)
    let tokenDoc: Record<string, unknown> = doc
    let guardCiphertext: boolean | undefined
    if (typeof options.encryptDoc === 'function') {
      try {
        const encrypted = await options.encryptDoc(entityType, doc, {
          organizationId: scopeOrg ?? null,
          tenantId: scopeTenant ?? null,
        })
        if (encrypted && typeof encrypted === 'object') {
          doc = omitCustomerLookupHashes(encrypted, entityType)
          tokenDoc = doc
        }
      } catch (encryptError) {
        // Falling through would write the plaintext document into entity_indexes,
        // which must stay encrypted at rest. Skip the row instead so the previously
        // encrypted row survives, and let the caller fail the run.
        await recordRowFailure(recordId, encryptError, 'query_index:reindex-batch:encrypt', {
          organizationId: scopeOrg ?? null,
          tenantId: scopeTenant ?? null,
        })
        continue
      }
    }
    if (searchConfig.enabled && typeof options.decryptDoc === 'function') {
      try {
        const decrypted = await options.decryptDoc(entityType, doc, {
          organizationId: scopeOrg ?? null,
          tenantId: scopeTenant ?? null,
        })
        if (decrypted && typeof decrypted === 'object') {
          // Rebuilt on the decrypted copy: `search_text` is on no encryption map, so the
          // aggregate composed at document-build time still concatenates the ciphertext
          // values the row carries at rest and tokenizes into rows nothing matches (#5625).
          // The copy keeps `doc` — the encrypted row written to `entity_indexes` — untouched.
          // A caller that passes no `decryptDoc` keeps the build-time aggregate by design:
          // without a decryption step there is no plaintext to recompose it from.
          guardCiphertext = options.ciphertextGuard?.()
          tokenDoc = rebuildAggregateSearchField(decrypted, { entityType, config: searchConfig, guardCiphertext })
        }
      } catch (decryptError) {
        // Only affects the search tokens built below; the indexed document itself is
        // unharmed, so the row still counts as written.
        logger.warn('Failed to decrypt index document for search tokens', { entityType, recordId })
        try {
          reportTelemetryError(decryptError, {
            module: 'query_index',
            code: 'query_index.reindex_batch_decrypt_failed',
            attributes: { entityType },
          })
        } catch {
          // Telemetry failures must not mask decrypt fallback handling.
        }
        guardCiphertext = true
        await recordIndexerError(
          { db },
          {
            source: 'fulltext',
            handler: 'query_index:reindex-batch:decrypt',
            error: decryptError,
            entityType,
            recordId,
            tenantId: scopeTenant ?? null,
            organizationId: scopeOrg ?? null,
          },
        ).catch(() => undefined)
      }
    }
    if (searchConfig.enabled) {
      guardCiphertext ??= options.ciphertextGuard?.()
    }
    basePayloads.push({
      entity_type: entityType,
      entity_id: recordId,
      organization_id: scopeOrg ?? null,
      tenant_id: scopeTenant ?? null,
      doc: filterIndexDocumentForStorage(doc, searchConfig),
      tokenDoc,
      ...(guardCiphertext === undefined ? {} : { guardCiphertext }),
      index_version: 1,
    })
    if (debugEnabled) {
      const sample = {
        display_name: (tokenDoc as any).display_name,
        first_name: (tokenDoc as any).first_name,
        last_name: (tokenDoc as any).last_name,
        brand_name: (tokenDoc as any).brand_name,
        legal_name: (tokenDoc as any).legal_name,
      }
      logger.debug('Reindex batch document', {
        entityType,
        recordId,
        organizationId: scopeOrg ?? null,
        tenantId: scopeTenant ?? null,
        sample,
      })
    }
  }

  const insertRows = basePayloads.map((payload) => ({
    entity_type: payload.entity_type,
    entity_id: payload.entity_id,
    organization_id: payload.organization_id,
    tenant_id: payload.tenant_id,
    doc: sql`${JSON.stringify(payload.doc)}::jsonb`,
    index_version: payload.index_version,
    created_at: sql`now()`,
    updated_at: sql`now()`,
    deleted_at: null,
  }))

  const gateRejectedPayloads: IndexRowPayload[] = []
  const tokenSourcePayloads: IndexRowPayload[] = []
  if (searchConfig.enabled) {
    const tokenGates = resolveSearchTokenIndexGates(entityType)
    for (const payload of basePayloads) {
      if (verifiedActiveProfileParentIds.has(payload.entity_id)) {
        markCustomerProfileParentVerifiedActive(payload.tokenDoc)
      }
      const allowed = !tokenGates.length || await passesSearchTokenIndexGates(entityType, tokenGates, {
        recordId: payload.entity_id,
        record: payload.tokenDoc,
        tenantId: payload.tenant_id,
        organizationId: payload.organization_id,
        queryEngine: options.searchTokenGateQueryEngine,
      })
      if (allowed) tokenSourcePayloads.push(payload)
      else gateRejectedPayloads.push(payload)
    }
  }

  const tenantEncryptedFieldsCache = new Map<string, Promise<Set<string> | null>>()
  const resolveBaseEncryptedFields = (
    tenantId: string | null,
    organizationId: string | null,
  ): Promise<Set<string> | null> => {
    const cacheKey = `${tenantId ?? '__null__'}|${organizationId ?? '__null__'}`
    const cached = tenantEncryptedFieldsCache.get(cacheKey)
    if (cached) return cached
    const pending = resolveEncryptedFieldsForTokenPolicy({
      entityType,
      tenantId,
      organizationId,
      encryption: options.encryptionService,
    })
    tenantEncryptedFieldsCache.set(cacheKey, pending)
    pending.catch(() => {
      if (tenantEncryptedFieldsCache.get(cacheKey) === pending) {
        tenantEncryptedFieldsCache.delete(cacheKey)
      }
    })
    return pending
  }

  const tokenPayloads = searchConfig.enabled
    ? await Promise.all(tokenSourcePayloads.map(async (payload) => {
        const baseEncrypted = await resolveBaseEncryptedFields(payload.tenant_id, payload.organization_id)
        const multilineCustomFields = new Set<string>(recordMultilineCfKeys.get(payload.entity_id) ?? [])
        let encryptedFields: Set<string> | null = cfDefinitionLookupFailed || baseEncrypted === null
          ? null
          : new Set<string>(baseEncrypted)
        const recordCfRows = customFieldMap.get(payload.entity_id) ?? []
        if (cfDefinitionIndex && recordCfRows.length > 0) {
          for (const cfRow of recordCfRows) {
            const allDefs = cfDefinitionIndex.get(normalizeDefinitionKey(cfRow.field_key)) ?? []
            const scopedDefs = allDefs.filter((entry) =>
              (entry.tenantId == null || entry.tenantId === payload.tenant_id)
              && (entry.organizationId == null || entry.organizationId === payload.organization_id),
            )
            const def = selectDefinitionForRecord(scopedDefs, payload.organization_id, payload.tenant_id)
            const normalizedCf = `cf:${String(cfRow.field_key).toLowerCase()}`
            if (def?.kind === 'multiline') {
              multilineCustomFields.add(normalizedCf)
            }
            if (encryptedFields !== null && def?.encrypted === true && isTenantDataEncryptionEnabled()) {
              encryptedFields.add(normalizedCf)
            }
          }
        }
        return {
          entityType: payload.entity_type,
          recordId: payload.entity_id,
          organizationId: payload.organization_id,
          tenantId: payload.tenant_id,
          doc: payload.tokenDoc,
          encryptedFields,
          multilineCustomFields,
          ...(options.keyDeps ? { keyDeps: options.keyDeps } : {}),
          ...(payload.guardCiphertext === undefined ? {} : { guardCiphertext: payload.guardCiphertext }),
        }
      }))
    : []

  const writeSearchTokens = async (payloads = tokenPayloads): Promise<void> => {
    if (!payloads.length && !gateRejectedPayloads.length) return
    try {
      for (const rejected of gateRejectedPayloads) {
        await deleteSearchTokensForRecord(db, {
          entityType: rejected.entity_type,
          recordId: rejected.entity_id,
          organizationId: rejected.organization_id,
          tenantId: rejected.tenant_id,
        })
      }
      await replaceSearchTokensForBatch(db, payloads)
    } catch (searchTokenError) {
      // Record instead of swallowing: a failed token write leaves fulltext search stale.
      // Not counted as a write failure — replaceSearchTokensForBatch is transactional, so
      // tokens end up stale rather than missing, and the record's next write rebuilds them.
      searchTokenFailures += 1
      await recordIndexerError(
        { db },
        { source: 'fulltext', handler: 'query_index:reindex-batch', error: searchTokenError, entityType, tenantId: scope.tenantId ?? null, organizationId: scope.orgId ?? null },
      ).catch(() => undefined)
    }
  }

  const buildResult = (written: number): UpsertIndexBatchResult => ({
    attempted: rows.length,
    written,
    failedRecordIds,
    searchTokenFailures,
  })

  if (!basePayloads.length) return buildResult(0)

  let bulkWriteFailed = false
  try {
    // One statement, so it is atomic on its own. Note the arbiter is
    // (entity_type, entity_id, organization_id_coalesced): two payloads sharing a
    // conflict key in the same batch would raise 21000 for the whole statement and
    // fall through to the per-row path below.
    await db
      .insertInto('entity_indexes' as any)
      .values(insertRows as any)
      .onConflict((oc: any) => oc
        .columns(['entity_type', 'entity_id', 'organization_id_coalesced'])
        .doUpdateSet({
          doc: sql`excluded.doc`,
          index_version: sql`excluded.index_version`,
          organization_id: sql`excluded.organization_id`,
          tenant_id: sql`excluded.tenant_id`,
          deleted_at: sql`excluded.deleted_at`,
          updated_at: sql`now()`,
        } as any))
      .execute()
  } catch (bulkError) {
    bulkWriteFailed = true
    logger.warn('Bulk index upsert failed; falling back to per-row writes', {
      entityType,
      records: basePayloads.length,
    })
    await recordIndexerError(
      { db },
      {
        source: 'query_index',
        handler: 'query_index:reindex-batch:bulk',
        error: bulkError,
        entityType,
        tenantId: scope.tenantId ?? null,
        organizationId: scope.orgId ?? null,
      },
    ).catch(() => undefined)
  }

  if (!bulkWriteFailed) {
    await writeSearchTokens()
    if (debugEnabled) {
      logger.debug('Reindex batch tokens', {
        entityType,
        records: basePayloads.length,
        scopeOrg: scope.orgId ?? null,
        scopeTenant: scope.tenantId ?? null,
      })
    }
    return buildResult(basePayloads.length)
  }

  // Deliberately NOT wrapped in a transaction. In Postgres a single failing statement
  // aborts the surrounding transaction, and COMMIT on an aborted transaction answers
  // with a ROLLBACK tag instead of raising — so one bad row used to discard the entire
  // batch while this function reported success (issue GSM-266). Each row here is an
  // independent, idempotent upsert; they share no invariant worth a transaction.
  let written = 0
  for (const payload of basePayloads) {
    try {
      if (await updateIndexRow(db, payload) > 0) {
        written += 1
        continue
      }
      try {
        await db
          .insertInto('entity_indexes' as any)
          .values({
            entity_type: payload.entity_type,
            entity_id: payload.entity_id,
            organization_id: payload.organization_id,
            tenant_id: payload.tenant_id,
            doc: sql`${JSON.stringify(payload.doc)}::jsonb`,
            index_version: payload.index_version,
            created_at: sql`now()`,
            updated_at: sql`now()`,
            deleted_at: null,
          } as any)
          .execute()
        written += 1
      } catch (insertError) {
        // A concurrent worker may have inserted the row between our UPDATE and INSERT.
        // Only a successful retry of the UPDATE proves the row is actually there.
        if (isUniqueViolation(insertError) && await updateIndexRow(db, payload) > 0) {
          written += 1
          continue
        }
        await recordRowFailure(payload.entity_id, insertError, 'query_index:reindex-batch:row', {
          organizationId: payload.organization_id,
          tenantId: payload.tenant_id,
        })
      }
    } catch (rowError) {
      await recordRowFailure(payload.entity_id, rowError, 'query_index:reindex-batch:row', {
        organizationId: payload.organization_id,
        tenantId: payload.tenant_id,
      })
    }
  }

  const failedRecordIdSet = new Set(failedRecordIds)
  await writeSearchTokens(tokenPayloads.filter((payload) => !failedRecordIdSet.has(payload.recordId)))
  return buildResult(written)
}
