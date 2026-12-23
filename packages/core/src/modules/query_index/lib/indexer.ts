import { isReservedSystemEntityType } from '@open-mercato/shared/lib/entities/system-entities'
import { isQueryIndexEntityExcluded } from './entity-exclusions'
import { randomUUID } from 'node:crypto'
import { resolveQueryIndexSourceTableMetadata } from './subscriber-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveEntityTableName as resolveFallbackEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { decryptIndexDocForTokens } from './decrypt-for-tokens'
import type { DecryptStatus } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  buildCustomFieldDefinitionIndexFromRows,
  normalizeDefinitionKey,
  selectDefinitionForRecord,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { type Kysely, type Transaction, sql } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import {
  getTranslatableFields,
  getTranslatableFieldsRegistry,
} from '@open-mercato/shared/lib/localization/translatable-fields'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import {
  replaceSearchTokensForRecord,
  deleteSearchTokensForRecord,
  resolveCiphertextGuard,
  resolveEncryptedFieldsForTokenPolicy,
} from './search-tokens'
import {
  attachAggregateSearchField,
  doesCustomerProfileParentMatchScope,
  filterIndexDocumentForStorage,
  isCustomerProfileEntityType,
  isCustomerProfileParentVerifiedActive,
  markCustomerProfileParentVerifiedActive,
  omitCustomerLookupHashes,
  omitCustomerPhoneLookupField,
  readCustomerProfileScope,
  rebuildAggregateSearchField,
} from './document'
import { isAddressCustomFieldHost, isAddressValuesIndexField } from '@open-mercato/core/modules/entities/lib/addressCustomFieldPolicy'
import { applyIndexDocEnrichers } from './doc-enrichers'
import {
  createSearchTokenGateQueryEngine,
  passesSearchTokenIndexGates,
  resolveSearchTokenIndexGates,
} from './search-entity-policy'

function resolveEntityTableName(em: EntityManager, entity: string): string {
  return resolveQueryIndexSourceTableMetadata(em, entity)?.table ?? resolveFallbackEntityTableName(em, entity)
}

const logger = createLogger('query_index').child({ component: 'indexer' })
const CF_DEFS_SAVEPOINT = 'om_search_token_cf_defs'

function reportTranslationsFailure(
  error: unknown,
  code: 'query_index.translations_read_failed' | 'query_index.translations_log_failed',
): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'query_index', code })
  } catch (telemetryError) {
    logger.warn('Failed to report index translations error', { err: telemetryError })
  }
}

type QueryIndexExecutor = Kysely<any> | Transaction<any>

type BuildDocParams = {
  entityType: string // '<module>:<entity>'
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
  trx?: QueryIndexExecutor
}

async function recordTokenMaintenanceFailure(em: EntityManager, scope: BuildDocParams, error: unknown): Promise<void> {
  const { entityType, recordId, tenantId, organizationId } = scope
  try {
    reportTelemetryError(error, {
      module: 'query_index',
      code: 'query_index.search_token_maintenance_failed',
      attributes: { entityType, recordId },
    })
  } catch (telemetryError) {
    logger.warn('Failed to report search token maintenance error', { err: telemetryError })
  }
  await recordIndexerError({ em }, {
    source: 'query_index',
    handler: 'query_index.upsert.search_tokens',
    entityType,
    recordId,
    tenantId: tenantId ?? null,
    organizationId: organizationId ?? null,
    error,
  }).catch((loggingError: unknown) => {
    logger.warn('Failed to record search token maintenance error', { err: loggingError })
  })
}

export async function buildIndexDoc(em: EntityManager, params: BuildDocParams): Promise<Record<string, any> | null> {
  if (isQueryIndexEntityExcluded(params.entityType) || isReservedSystemEntityType(params.entityType)) return null
  const db = params.trx ?? (em as any).getKysely()
  const baseTable = resolveEntityTableName(em, params.entityType)

  // Fetch base row
  const baseRow = await db
    .selectFrom(baseTable as any)
    .selectAll()
    .where('id' as any, '=', params.recordId)
    .executeTakeFirst() as Record<string, any> | undefined
  if (!baseRow) return null
  const docSources: Array<Record<string, any>> = []

  // Attach the core customer entity when indexing customer profiles so search tokens see the combined row
  let parentEntityRow: Record<string, any> | null = null
  if (isCustomerProfileEntityType(params.entityType)) {
    const entityId = (baseRow as any).entity_id ?? (baseRow as any).entityId
    const profileScope = readCustomerProfileScope(baseRow)
    if (!entityId || !profileScope.tenantId || !profileScope.organizationId) return null
    const entityRow = await db
      .selectFrom('customer_entities' as any)
      .selectAll()
      .where('id' as any, '=', entityId)
      .where('tenant_id' as any, '=', profileScope.tenantId)
      .where('organization_id' as any, '=', profileScope.organizationId)
      .executeTakeFirst() as Record<string, any> | undefined
    if (!entityRow || entityRow.deleted_at != null || !doesCustomerProfileParentMatchScope(baseRow, entityRow)) return null
    docSources.push(entityRow)
    parentEntityRow = entityRow
  }
  void parentEntityRow

  // Build base document (snake_case keys as in DB)
  let doc: Record<string, any> = {}
  docSources.push(baseRow)
  for (const source of docSources) {
    for (const [k, v] of Object.entries(source)) {
      if (!isAddressValuesIndexField(params.entityType, k)) doc[k] = v
    }
  }
  omitCustomerPhoneLookupField(doc, params.entityType)

  // Attach custom fields under flat keys 'cf:<key>'
  let cfQuery = db
    .selectFrom('custom_field_values' as any)
    .select([
      'field_key' as any,
      'value_text' as any,
      'value_multiline' as any,
      'value_int' as any,
      'value_float' as any,
      'value_bool' as any,
    ])
    .where('entity_id' as any, '=', params.entityType)
    .where('record_id' as any, '=', String(params.recordId))

  if (params.organizationId != null) {
    cfQuery = cfQuery.where((eb: any) => eb.or([
      eb('organization_id' as any, '=', params.organizationId),
      eb('organization_id' as any, 'is', null),
    ]))
  } else {
    cfQuery = cfQuery.where('organization_id' as any, 'is', null)
  }

  if (params.tenantId != null) {
    cfQuery = cfQuery.where((eb: any) => eb.or([
      eb('tenant_id' as any, '=', params.tenantId),
      eb('tenant_id' as any, 'is', null),
    ]))
  } else {
    cfQuery = cfQuery.where('tenant_id' as any, 'is', null)
  }

  const cfRows = isAddressCustomFieldHost(params.entityType)
    ? []
    : await cfQuery.execute() as Array<Record<string, any>>

  const cfMap: Record<string, any[]> = {}
  for (const r of cfRows) {
    const key = String(r.field_key)
    const cfKey = `cf:${key}`
    const val = r.value_bool ?? r.value_int ?? r.value_float ?? r.value_text ?? r.value_multiline ?? null
    if (!cfMap[cfKey]) cfMap[cfKey] = []
    cfMap[cfKey].push(val)
  }

  const multiKeys = new Set<string>()
  const fieldKeys = Object.keys(cfMap).map((key) => key.slice(3))
  if (fieldKeys.length > 0) {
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
      .where('entity_id' as any, '=', params.entityType)
      .where('key' as any, 'in', fieldKeys)
      .where('is_active' as any, '=', true)
      .where('deleted_at' as any, 'is', null)

    if (params.organizationId != null) {
      defQuery = defQuery.where((eb: any) => eb.or([
        eb('organization_id' as any, '=', params.organizationId),
        eb('organization_id' as any, 'is', null),
      ]))
    } else {
      defQuery = defQuery.where('organization_id' as any, 'is', null)
    }

    if (params.tenantId != null) {
      defQuery = defQuery.where((eb: any) => eb.or([
        eb('tenant_id' as any, '=', params.tenantId),
        eb('tenant_id' as any, 'is', null),
      ]))
    } else {
      defQuery = defQuery.where('tenant_id' as any, 'is', null)
    }

    const defRows = await defQuery.execute() as Array<Record<string, any>>
    const definitionIndex = buildCustomFieldDefinitionIndexFromRows(
      defRows.map((row): CustomFieldDefinitionRow => ({
        key: String(row.key ?? ''),
        entityId: params.entityType,
        kind: typeof row.kind === 'string' ? row.kind : null,
        configJson: row.config_json,
        organizationId: row.organization_id ?? null,
        tenantId: row.tenant_id ?? null,
        deletedAt: row.deleted_at ?? null,
        updatedAt: row.updated_at ?? null,
      })),
      { organizationIds: params.organizationId ? [params.organizationId] : [] },
    )
    for (const key of fieldKeys) {
      const definitions = definitionIndex.get(normalizeDefinitionKey(key)) ?? []
      const definition = selectDefinitionForRecord(
        definitions,
        params.organizationId ?? null,
        params.tenantId ?? null,
      )
      if (definition?.multi) multiKeys.add(key)
    }
  }

  for (const [key, arr] of Object.entries(cfMap)) {
    // Cardinality belongs to the field definition, not the current row count:
    // a multi field containing one value must still hydrate as an array.
    const fieldKey = key.slice(3)
    doc[key] = multiKeys.has(fieldKey) || arr.length > 1 ? arr : arr[0]
  }

  const translationsAvailable = tryGetModules()?.some((module) => module.id === 'translations')
    ?? listEntityMetadata(em).some((metadata) => metadata.tableName === 'entity_translations')
  if (translationsAvailable) {
    // Attach translations under flat keys 'l10n:{locale}:{field}'
    const translationsSavepoint = db.isTransaction ? `om_translations_${randomUUID()}` : null
    if (translationsSavepoint) await sql`SAVEPOINT ${sql.id(translationsSavepoint)}`.execute(db)
    try {
      const translationRow = await db
        .selectFrom('entity_translations' as any)
        .select(['translations' as any])
        .where('entity_type' as any, '=', params.entityType)
        .where('entity_id' as any, '=', String(params.recordId))
        .where(sql`tenant_id is not distinct from ${params.tenantId ?? null}`)
        .where(sql`organization_id is not distinct from ${params.organizationId ?? null}`)
        .executeTakeFirst() as { translations: Record<string, Record<string, unknown>> | null } | undefined

      if (translationRow?.translations && typeof translationRow.translations === 'object') {
        for (const [locale, fields] of Object.entries(translationRow.translations)) {
          if (!fields || typeof fields !== 'object') continue
          for (const [field, value] of Object.entries(fields as Record<string, unknown>)) {
            if (typeof value === 'string' && value.length > 0) {
              doc[`l10n:${locale}:${field}`] = value
            }
          }
        }
      }
    } catch (translationsError) {
      if (translationsSavepoint) {
        await sql`ROLLBACK TO SAVEPOINT ${sql.id(translationsSavepoint)}`.execute(db)
      }
      reportTranslationsFailure(translationsError, 'query_index.translations_read_failed')
      await recordIndexerError(
        { db },
        {
          source: 'query_index',
          handler: 'query_index:build-index-doc:translations',
          error: translationsError,
          entityType: params.entityType,
          recordId: params.recordId,
          tenantId: params.tenantId ?? null,
          organizationId: params.organizationId ?? null,
        },
      ).catch((loggingError: unknown) => reportTranslationsFailure(loggingError, 'query_index.translations_log_failed'))
    } finally {
      if (translationsSavepoint) {
        try {
          await sql`RELEASE SAVEPOINT ${sql.id(translationsSavepoint)}`.execute(db)
        } catch (loggingError) {
          await sql`ROLLBACK TO SAVEPOINT ${sql.id(translationsSavepoint)}`.execute(db)
          await sql`RELEASE SAVEPOINT ${sql.id(translationsSavepoint)}`.execute(db)
          reportTranslationsFailure(loggingError, 'query_index.translations_log_failed')
        }
      }
    }
  }

  await applyIndexDocEnrichers(db, params.entityType, [{
    recordId: String(params.recordId),
    doc,
    tenantId: params.tenantId ?? null,
    organizationId: params.organizationId ?? null,
  }])

  // Kept outside the guard below: a failure while building the aggregate search field is a
  // bug in the aggregation or its configuration, and must surface instead of being mistaken
  // for an encryption failure and silently skipping encryption.
  doc = attachAggregateSearchField(omitCustomerLookupHashes(doc, params.entityType), { entityType: params.entityType })

  try {
    const encryption = resolveTenantEncryptionService(em as any)
    doc = await encryptIndexDocForStorage(
      params.entityType,
      doc,
      {
        tenantId: params.tenantId ?? null,
        organizationId: params.organizationId ?? null,
        ...(params.trx ? { em, trx: params.trx } : {}),
      },
      encryption,
    )
  } catch (error) {
    // `encryptIndexDocForStorage` already returns the document untouched when encryption is
    // absent or disabled, so a throw here is always a genuine encryption failure. Returning
    // `doc` would hand the caller the plaintext document to write into `entity_indexes`,
    // which must stay encrypted at rest; returning `null` would mean "record gone" and make
    // `upsertIndexRow` delete a healthy index row. Fail loudly instead: the projection keeps
    // its previous, correctly encrypted contents and the `query_index.upsert_one` subscriber
    // persists the error via `recordIndexerError`.
    logger.error('Index document encryption failed; refusing to return an unencrypted document', {
      entityType: params.entityType,
      recordId: params.recordId,
      tenantId: params.tenantId ?? null,
      organizationId: params.organizationId ?? null,
      err: error,
    })
    throw error
  }

  const finalDoc = omitCustomerLookupHashes(doc, params.entityType)
  if (parentEntityRow) {
    markCustomerProfileParentVerifiedActive(finalDoc)
  }
  return finalDoc
}

export type UpsertIndexResult = {
  doc: Record<string, any> | null
  existed: boolean
  wasDeleted: boolean
  created: boolean
  revived: boolean
  projectionWriteId?: string
}

// A projection writer and its deferred token pass use separate transactions.
// Compare the tuple's writing transaction, since newer documents can serialize identically.
export const projectionWriteIdSelection = sql<string>`xmin::text`.as('projectionWriteId')

export type QueryIndexRefreshLockScope = {
  entityType: string
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
}

function supportsRawSqlExecution(executor: unknown): boolean {
  if (!executor || typeof executor !== 'object') return false
  const candidate = executor as { getExecutor?: unknown; executeQuery?: unknown }
  return typeof candidate.getExecutor === 'function' || typeof candidate.executeQuery === 'function'
}

export function requiresQueryIndexRefreshLock(entityType: string): boolean {
  const modules = tryGetModules()
  if (modules && !modules.some((module) => module.id === 'translations')) {
    return false
  }
  const registry = getTranslatableFieldsRegistry()
  if (Object.keys(registry).length === 0) return true
  return Boolean(getTranslatableFields(entityType))
}

export async function acquireQueryIndexRefreshLock(
  trx: QueryIndexExecutor,
  scope: QueryIndexRefreshLockScope,
): Promise<void> {
  if (!supportsRawSqlExecution(trx)) return
  const lockKey = `om:qi:refresh:${scope.entityType}:${String(scope.recordId)}:${scope.tenantId ?? ''}:${scope.organizationId ?? ''}`
  await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
}

function scopeEntityIndexes<QB extends { where: (...args: any[]) => QB }>(
  q: QB,
  args: { entityType: string; recordId: string; organizationId?: string | null; tenantId?: string | null },
): QB {
  let chain = q.where('entity_type' as any, '=', args.entityType)
  chain = chain.where('entity_id' as any, '=', String(args.recordId))
  chain = args.organizationId == null
    ? chain.where('organization_id' as any, 'is', null as any)
    : chain.where('organization_id' as any, '=', args.organizationId)
  chain = chain.where(sql`tenant_id is not distinct from ${args.tenantId ?? null}`)
  return chain
}

type UpsertIndexRowArgs = {
  entityType: string
  recordId: string
  organizationId?: string | null
  tenantId?: string | null
  searchTokenDoc?: Record<string, unknown> | null
  deferSearchTokens?: boolean
  trx?: QueryIndexExecutor
  refreshLockHeld?: boolean
}

async function upsertIndexRowProjection(
  em: EntityManager,
  args: UpsertIndexRowArgs,
  executor: QueryIndexExecutor,
  callerProvidedTrx: boolean,
  runTokensOutsideTrx: boolean,
): Promise<UpsertIndexResult> {
  const existing = await scopeEntityIndexes(
    executor.selectFrom('entity_indexes' as any).select(['id' as any, 'deleted_at' as any]),
    args,
  ).executeTakeFirst() as { id: string; deleted_at: Date | null } | undefined

  const existed = !!existing
  const wasDeleted = !!existing && existing.deleted_at != null

  const doc = await buildIndexDoc(em, args)
  if (!doc) {
    const deleteIndexRow = async () => {
      if (!existed) return
      await scopeEntityIndexes(
        executor.deleteFrom('entity_indexes' as any) as any,
        args,
      ).execute()
    }
    const clearTokens = async () => {
      if (args.deferSearchTokens) return
      try {
        await reindexSearchTokensForRecord(em, {
          entityType: args.entityType,
          recordId: args.recordId,
          organizationId: args.organizationId ?? null,
          tenantId: args.tenantId ?? null,
          doc: null,
          trx: callerProvidedTrx ? args.trx : undefined,
        })
      } catch (error) {
        if (callerProvidedTrx) throw error
        await recordTokenMaintenanceFailure(em, args, error)
      }
    }
    if (callerProvidedTrx) {
      // Inside a shared transaction (`alwaysConsistent = true` or `translationRefresh`), delete
      // `entity_indexes` before acquiring the search-token advisory lock to match lock order
      // (`om:qi:refresh` -> `entity_indexes` -> `om:st`) and prevent AB-BA deadlocks.
      await deleteIndexRow()
      await clearTokens()
    } else if (runTokensOutsideTrx) {
      await deleteIndexRow()
    } else {
      // Outside a transaction, clear tokens first so failed cleanup still leaves the projection for retry.
      await clearTokens()
      await deleteIndexRow()
    }
    return { doc: null, existed, wasDeleted, created: false, revived: false }
  }

  const storedDoc = sql`${JSON.stringify(filterIndexDocumentForStorage(doc))}::jsonb`
  const payload = {
    entity_type: args.entityType,
    entity_id: String(args.recordId),
    organization_id: args.organizationId ?? null,
    tenant_id: args.tenantId ?? null,
    doc: storedDoc,
    index_version: 1,
    updated_at: sql`now()`,
    deleted_at: null,
  }

  // Prefer modern upsert keyed by coalesced org id when available; fallback to update-then-insert
  let projectionWriteId: string | undefined
  try {
    const inserted = await executor
      .insertInto('entity_indexes' as any)
      .values({ ...payload, created_at: sql`now()` } as any)
      .onConflict((oc: any) => oc
        .columns(['entity_type', 'entity_id', 'organization_id_coalesced'])
        .doUpdateSet({
          tenant_id: args.tenantId ?? null,
          doc: storedDoc,
          index_version: 1,
          updated_at: sql`now()`,
          deleted_at: null,
        } as any))
      .returning(projectionWriteIdSelection)
      .executeTakeFirst()
    projectionWriteId = inserted?.projectionWriteId
  } catch {
    // Fallback for schemas without organization_id_coalesced column/index
    const updated = await scopeEntityIndexes(
      executor.updateTable('entity_indexes' as any).set(payload as any) as any,
      args,
    ).returning(projectionWriteIdSelection).executeTakeFirst() as { projectionWriteId: string } | undefined
    projectionWriteId = updated?.projectionWriteId
    if (!updated) {
      try {
        const inserted = await executor
          .insertInto('entity_indexes' as any)
          .values({ ...payload, created_at: sql`now()` } as any)
          .returning(projectionWriteIdSelection)
          .executeTakeFirst()
        projectionWriteId = inserted?.projectionWriteId
      } catch (error) {
        if (callerProvidedTrx || (executor as { isTransaction?: boolean }).isTransaction === true) throw error
      }
    }
  }

  const created = !existed
  const revived = existed && wasDeleted
  if (!runTokensOutsideTrx && !args.deferSearchTokens) {
    try {
      await reindexSearchTokensForRecord(em, {
        entityType: args.entityType,
        recordId: args.recordId,
        organizationId: args.organizationId ?? null,
        tenantId: args.tenantId ?? null,
        doc,
        searchTokenDoc: args.searchTokenDoc ?? null,
        trx: callerProvidedTrx ? args.trx : undefined,
      })
    } catch (error) {
      if (callerProvidedTrx) throw error
      await recordTokenMaintenanceFailure(em, args, error)
    }
  }
  return {
    doc,
    existed,
    wasDeleted,
    created,
    revived,
    ...(projectionWriteId === undefined ? {} : { projectionWriteId }),
  }
}

export async function upsertIndexRow(
  em: EntityManager,
  args: UpsertIndexRowArgs,
): Promise<UpsertIndexResult> {
  const needsRefreshLock = !args.refreshLockHeld && requiresQueryIndexRefreshLock(args.entityType)
  if (args.trx) {
    if (needsRefreshLock && (args.trx as { isTransaction?: boolean }).isTransaction === true) {
      await acquireQueryIndexRefreshLock(args.trx, args)
    }
    return upsertIndexRowProjection(em, args, args.trx, true, false)
  }

  const baseExecutor = em.getKysely<Record<string, Record<string, unknown>>>()
  const isAmbientTransaction = (baseExecutor as { isTransaction?: boolean } | undefined)?.isTransaction === true
  if (
    needsRefreshLock
    && baseExecutor
    && !isAmbientTransaction
    && typeof baseExecutor.transaction === 'function'
    && supportsRawSqlExecution(baseExecutor)
  ) {
    const result = await baseExecutor.transaction().execute(async (trx: QueryIndexExecutor) => {
      await acquireQueryIndexRefreshLock(trx, args)
      return upsertIndexRowProjection(em, { ...args, trx, refreshLockHeld: true }, trx, false, true)
    })
    // The search-token rebuild (DELETE + chunked INSERT) is the heavy tail of indexing.
    // Callers that defer it (the upsert subscriber) run `reindexSearchTokensForRecord`
    // after this projection update and await its completion within the accepted invocation.
    if (!args.deferSearchTokens) {
      try {
        await reindexSearchTokensForRecord(em, {
          entityType: args.entityType,
          recordId: args.recordId,
          organizationId: args.organizationId ?? null,
          tenantId: args.tenantId ?? null,
          doc: result.doc,
          searchTokenDoc: result.doc ? (args.searchTokenDoc ?? null) : undefined,
        })
      } catch (error) {
        await recordTokenMaintenanceFailure(em, args, error)
      }
    }
    return result
  }

  if (needsRefreshLock && isAmbientTransaction) {
    await acquireQueryIndexRefreshLock(baseExecutor, args)
  }
  return upsertIndexRowProjection(em, args, baseExecutor, false, false)
}

/**
 * Rebuilds (or clears, when `doc` is null) the search-token rows for a single record.
 * This is the asynchronous-friendly tail of `upsertIndexRow`: it does not touch the
 * `entity_indexes` projection that list endpoints read, so it can run out-of-band
 * without making query-index reads inconsistent.
 */
export async function reindexSearchTokensForRecord(
  em: EntityManager,
  args: {
    entityType: string
    recordId: string
    organizationId?: string | null
    tenantId?: string | null
    doc: Record<string, any> | null
    searchTokenDoc?: Record<string, unknown> | null
    trx?: QueryIndexExecutor
  },
): Promise<void> {
  const db = args.trx ?? (em as any).getKysely()
  if (!args.doc || isQueryIndexEntityExcluded(args.entityType) || isReservedSystemEntityType(args.entityType)) {
    await deleteSearchTokensForRecord(db, {
      entityType: args.entityType,
      recordId: args.recordId,
      organizationId: args.organizationId ?? null,
      tenantId: args.tenantId ?? null,
    }, { trx: args.trx })
    return
  }
  const effectiveTrx = args.trx ?? ((db as { isTransaction?: boolean }).isTransaction === true ? db : undefined)
  const encryption = resolveTenantEncryptionService(em as any)
  const decryptStatus: DecryptStatus = {}
  const tokenDoc = args.searchTokenDoc ?? await decryptIndexDocForTokens(
    args.entityType,
    args.doc,
    {
      tenantId: args.tenantId ?? null,
      organizationId: args.organizationId ?? null,
      ...(effectiveTrx ? { em, trx: effectiveTrx } : {}),
    },
    encryption,
    new Map<string | null, string | null>(),
    decryptStatus,
  )
  const guardCiphertext = resolveCiphertextGuard(encryption, decryptStatus)
  if (isCustomerProfileEntityType(args.entityType) && isCustomerProfileParentVerifiedActive(args.doc)) {
    markCustomerProfileParentVerifiedActive(tokenDoc)
  }
  const gates = resolveSearchTokenIndexGates(args.entityType)
  if (gates.length) {
    const allowed = await passesSearchTokenIndexGates(args.entityType, gates, {
      recordId: String(args.recordId),
      record: tokenDoc,
      tenantId: args.tenantId ?? null,
      organizationId: args.organizationId ?? null,
      queryEngine: createSearchTokenGateQueryEngine(em, effectiveTrx, encryption),
      executor: effectiveTrx,
    })
    if (!allowed) {
      await deleteSearchTokensForRecord(db, {
        entityType: args.entityType,
        recordId: args.recordId,
        organizationId: args.organizationId ?? null,
        tenantId: args.tenantId ?? null,
      }, { trx: effectiveTrx })
      return
    }
  }
  // Rebuilt on the decrypted document: the aggregate stored in `entity_indexes` was
  // composed from the row as it sits at rest, so for every encryption-mapped field it
  // holds ciphertext no user query can ever match (#5625). `resolveSearchConfig` re-parses
  // the environment on every call, so it is resolved once and threaded into both the
  // rebuild and the token writer — that also makes the aggregate's blocklist filter and
  // the per-field one provably read the same snapshot, as the batch path already does.
  const searchConfig = resolveSearchConfig()
  const searchDoc = rebuildAggregateSearchField(omitCustomerLookupHashes(tokenDoc, args.entityType), {
    entityType: args.entityType,
    config: searchConfig,
    guardCiphertext,
  })
  const cfDocKeys = Object.keys(searchDoc)
    .filter((key) => key.startsWith('cf:'))
    .map((key) => key.slice(3))
    .filter((key) => key.length > 0)
  let encryptedCustomFields: Set<string> | null = new Set<string>()
  const multilineCustomFields = new Set<string>()
  if (cfDocKeys.length > 0) {
    const cfDefTrx = effectiveTrx && (effectiveTrx as { isTransaction?: boolean }).isTransaction === true
      ? effectiveTrx
      : null
    let savepointCreated = false
    try {
      const reader = effectiveTrx ?? db
      if (cfDefTrx) {
        await sql.raw(`SAVEPOINT ${CF_DEFS_SAVEPOINT}`).execute(cfDefTrx)
        savepointCreated = true
      }
      let defQuery = reader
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
        .where('entity_id' as any, '=', args.entityType)
        .where('key' as any, 'in', cfDocKeys)
        .where('is_active' as any, '=', true)
        .where('deleted_at' as any, 'is', null)
      if (args.organizationId != null) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('organization_id' as any, '=', args.organizationId),
          eb('organization_id' as any, 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('organization_id' as any, 'is', null)
      }
      if (args.tenantId != null) {
        defQuery = defQuery.where((eb: any) => eb.or([
          eb('tenant_id' as any, '=', args.tenantId),
          eb('tenant_id' as any, 'is', null),
        ]))
      } else {
        defQuery = defQuery.where('tenant_id' as any, 'is', null)
      }
      const defRows = await defQuery.execute() as Array<Record<string, any>>
      if (cfDefTrx && savepointCreated) {
        await sql.raw(`RELEASE SAVEPOINT ${CF_DEFS_SAVEPOINT}`).execute(cfDefTrx)
        savepointCreated = false
      }
      const definitionIndex = buildCustomFieldDefinitionIndexFromRows(
        defRows.map((row): CustomFieldDefinitionRow => ({
          key: String(row.key ?? ''),
          entityId: args.entityType,
          kind: typeof row.kind === 'string' ? row.kind : null,
          configJson: row.config_json,
          organizationId: row.organization_id ?? null,
          tenantId: row.tenant_id ?? null,
          deletedAt: row.deleted_at ?? null,
          updatedAt: row.updated_at ?? null,
        })),
        { organizationIds: args.organizationId ? [args.organizationId] : [] },
      )
      for (const cfKey of cfDocKeys) {
        const definitions = definitionIndex.get(normalizeDefinitionKey(cfKey)) ?? []
        const definition = selectDefinitionForRecord(
          definitions,
          args.organizationId ?? null,
          args.tenantId ?? null,
        )
        const normalizedCf = `cf:${cfKey.toLowerCase()}`
        if (definition?.kind === 'multiline') {
          multilineCustomFields.add(normalizedCf)
        }
        if (definition?.encrypted === true && isTenantDataEncryptionEnabled()) {
          encryptedCustomFields.add(normalizedCf)
        }
      }
    } catch (cfDefError) {
      let savepointRecovered = false
      if (cfDefTrx && savepointCreated) {
        try {
          await sql.raw(`ROLLBACK TO SAVEPOINT ${CF_DEFS_SAVEPOINT}`).execute(cfDefTrx)
          await sql.raw(`RELEASE SAVEPOINT ${CF_DEFS_SAVEPOINT}`).execute(cfDefTrx)
          savepointRecovered = true
        } catch (rollbackError) {
          logger.warn('Failed to roll back custom_field_defs savepoint', {
            entityType: args.entityType,
            err: rollbackError,
          })
        }
      }
      logger.warn('Failed to load custom_field_defs for search-token policy; failing closed', {
        entityType: args.entityType,
        err: cfDefError,
      })
      try {
        reportTelemetryError(cfDefError, {
          module: 'query_index',
          code: 'query_index.custom_field_defs_lookup_failed',
          attributes: { entityType: args.entityType },
        })
      } catch {
        // Telemetry failures must not break fail-closed custom_field_defs handling.
      }
      if (cfDefTrx && !savepointRecovered) {
        throw cfDefError
      }
      encryptedCustomFields = null
    }
  }
  const encryptedFields = await resolveEncryptedFieldsForTokenPolicy({
    entityType: args.entityType,
    tenantId: args.tenantId ?? null,
    organizationId: args.organizationId ?? null,
    encryption,
    encryptedCustomFields,
    candidateDoc: searchDoc,
    em,
    ...(effectiveTrx ? { trx: effectiveTrx } : {}),
  })
  await replaceSearchTokensForRecord(db, {
    entityType: args.entityType,
    recordId: args.recordId,
    organizationId: args.organizationId ?? null,
    tenantId: args.tenantId ?? null,
    doc: searchDoc,
    config: searchConfig,
    guardCiphertext,
    encryptedFields,
    multilineCustomFields,
    keyDeps: encryption ? { encryptionService: encryption } : undefined,
  }, { trx: effectiveTrx })
}

export async function markDeleted(
  em: EntityManager,
  args: {
    entityType: string
    recordId: string
    organizationId?: string | null
    tenantId?: string | null
    trx?: QueryIndexExecutor
    purgeOrphanTokens?: boolean
  }
): Promise<{ wasActive: boolean }> {
  const executor = args.trx ?? (em as any).getKysely()
  const existing = await scopeEntityIndexes(
    executor.selectFrom('entity_indexes' as any).select(['deleted_at' as any]),
    args,
  ).executeTakeFirst() as { deleted_at: Date | null } | undefined

  const wasActive = !!existing && existing.deleted_at == null

  const clearTokens = () =>
    deleteSearchTokensForRecord(executor, {
      entityType: args.entityType,
      recordId: args.recordId,
      organizationId: args.organizationId ?? null,
      tenantId: args.tenantId ?? null,
    }, { trx: args.trx })
  if (!existing) {
    if (args.purgeOrphanTokens) await clearTokens()
  } else {
    const deleteIndexRow = () =>
      scopeEntityIndexes(
        executor.deleteFrom('entity_indexes' as any) as any,
        args,
      ).execute()
    // Inside a shared transaction (`alwaysConsistent = true`), delete `entity_indexes` before
    // acquiring the search-token advisory lock so `markDeleted` matches `upsertIndexRow`'s lock
    // order (`entity_indexes` -> advisory lock) and avoids AB-BA deadlocks. Outside a transaction,
    // clear tokens first so a token-delete failure leaves the projection intact for subscriber retry.
    if (args.trx) {
      await deleteIndexRow()
      await clearTokens()
    } else {
      await clearTokens()
      await deleteIndexRow()
    }
  }

  return { wasActive }
}
