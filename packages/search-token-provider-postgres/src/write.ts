import { sql } from 'kysely'
import {
  acquireShadowLock,
  acquireShadowLockKeys,
  acquireShadowLocks,
  isSearchTokenUuid,
  isTransactionalExecutor,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
} from './locks'
import type {
  LogicalBatchRecordEntry,
  LogicalBatchWriteInput,
  LogicalLegacyTokenRow,
  LogicalRecordDeleteInput,
  LogicalRecordWriteInput,
  SearchTokenDbExecutor,
  SearchTokenHostCallbacks,
  SearchTokenKeySet,
  SearchTokenProbeExecutor,
  SearchTokenStorageMode,
} from './types'

const INSERT_BATCH_SIZE = 500
const SIGNATURE_SEPARATOR = String.fromCharCode(0)

type CompactSearchTokenRow = {
  token_hash: string
  tenant_id: string | null
  organization_id: string | null
  entity_id: string
  entity_type: number
  field: number
  key_version: number
}

type TokenRowLike = { field?: unknown; token_hash?: unknown; token?: unknown; key_version?: unknown }

function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) return [items]
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function legacyTokenSignature(row: TokenRowLike): string {
  return [
    String(row.field ?? ''),
    String(row.token_hash ?? ''),
    row.token == null ? '' : String(row.token),
  ].join(SIGNATURE_SEPARATOR)
}

function compactTokenSignature(row: TokenRowLike): string {
  return [
    String(row.field ?? ''),
    String(row.token_hash ?? ''),
    String(row.key_version ?? 0),
  ].join(SIGNATURE_SEPARATOR)
}

function tallyOf(
  rows: Iterable<TokenRowLike>,
  sign: (row: TokenRowLike) => string,
): Map<string, number> {
  const tally = new Map<string, number>()
  for (const row of rows) {
    const signature = sign(row)
    tally.set(signature, (tally.get(signature) ?? 0) + 1)
  }
  return tally
}

function tallyEquals(a: Map<string, number> | undefined, b: Map<string, number> | undefined): boolean {
  const left = a ?? new Map<string, number>()
  const right = b ?? new Map<string, number>()
  if (left.size !== right.size) return false
  for (const [key, count] of left.entries()) {
    if (right.get(key) !== count) return false
  }
  return true
}

function tallyTokenRows<TRow extends TokenRowLike>(
  rows: Iterable<TRow>,
  keyOf: (row: TRow) => string,
  sign: (row: TokenRowLike) => string,
): Map<string, Map<string, number>> {
  const tallies = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const key = keyOf(row)
    const tally = tallies.get(key) ?? new Map<string, number>()
    const signature = sign(row)
    tally.set(signature, (tally.get(signature) ?? 0) + 1)
    tallies.set(key, tally)
  }
  return tallies
}

type NullableScopeWhereBuilder<T> = {
  where(column: 'tenant_id' | 'organization_id', op: 'is', value: null): T
  where(column: 'tenant_id' | 'organization_id', op: '=', value: string): T
}

function applyNullableScope<T extends NullableScopeWhereBuilder<T>>(
  query: T,
  column: 'tenant_id' | 'organization_id',
  value: string | null,
): T {
  return value === null ? query.where(column, 'is', null) : query.where(column, '=', value)
}

async function runInTransactionIfNeeded<T>(
  db: SearchTokenDbExecutor,
  callback: (trx: SearchTokenDbExecutor) => Promise<T>,
  options?: { inCallerTx?: boolean },
): Promise<T> {
  if (options?.inCallerTx || isTransactionalExecutor(db)) {
    return callback(db)
  }
  return (db as { transaction: () => { execute: (fn: (trx: SearchTokenDbExecutor) => Promise<T>) => Promise<T> } })
    .transaction()
    .execute(callback)
}

function collectBatchShadowLockKeys(
  excludedBuckets: ReadonlyMap<string, { entityType: string; ids: ReadonlySet<string> }>,
  byEntity: ReadonlyMap<string, readonly LogicalBatchRecordEntry[]>,
  scopeDeleteToDocFields: boolean,
): string[] {
  const lockKeys: string[] = []
  for (const bucket of excludedBuckets.values()) {
    for (const id of bucket.ids) {
      if (!isSearchTokenUuid(id)) continue
      lockKeys.push(`om:st:${bucket.entityType}:${normalizeSearchTokenUuid(id)}`)
    }
  }
  for (const [entityType, entries] of byEntity.entries()) {
    const validEntries = entries.filter((entry) => {
      if (!isSearchTokenUuid(String(entry.recordId))) return false
      if (scopeDeleteToDocFields && entry.docFields.length === 0) return false
      return true
    })
    if (!validEntries.length) continue
    const hasAnyTokens = validEntries.some((entry) => entry.tokens.length > 0)
    if (!hasAnyTokens && scopeDeleteToDocFields) {
      for (const entry of validEntries) {
        const candidateSet = new Set(entry.compactDeleteCandidateFields)
        if (!entry.docFields.some((field) => candidateSet.has(field))) continue
        lockKeys.push(`om:st:${entityType}:${normalizeSearchTokenUuid(String(entry.recordId))}`)
      }
      continue
    }
    for (const entry of validEntries) {
      lockKeys.push(`om:st:${entityType}:${normalizeSearchTokenUuid(String(entry.recordId))}`)
    }
  }
  return lockKeys
}

export function createPostgresWriteService(
  host: SearchTokenHostCallbacks,
  deps: {
    withStorageModeRetry: <T>(
      db: SearchTokenProbeExecutor,
      operation: (mode: SearchTokenStorageMode) => Promise<T>,
      options?: { inCallerTx?: boolean },
    ) => Promise<T>
    lookupEntityTypeId: (
      db: SearchTokenDbExecutor,
      entityType: string,
      options?: { bypassNegativeCache?: boolean; inCallerTx?: boolean },
    ) => Promise<number | null>
    lookupFieldIds: (
      db: SearchTokenDbExecutor,
      fields: Iterable<string>,
      options?: { inCallerTx?: boolean },
    ) => Promise<Map<string, number>>
    ensureEntityTypeId: (
      db: SearchTokenDbExecutor,
      entityType: string,
      options?: { inCallerTx?: boolean },
    ) => Promise<number>
    ensureFieldIds: (
      db: SearchTokenDbExecutor,
      fields: Iterable<string>,
      options?: { inCallerTx?: boolean },
    ) => Promise<Map<string, number>>
  },
) {
  const debug = (event: string, payload: Record<string, unknown>): void => {
    if (!host.isDebugEnabled?.()) return
    try {
      host.logger.debug('Search token event', { event, payload })
    } catch {
      // ignore
    }
  }

  const resolveCompactDeleteFieldIds = async (
    executor: SearchTokenDbExecutor,
    candidateFields: readonly string[],
    knownFieldIds?: ReadonlyMap<string, number>,
    options?: { inCallerTx?: boolean },
  ): Promise<number[]> => {
    if (!candidateFields.length) return []
    const ids = new Set<number>()
    const toLookup: string[] = []
    for (const field of candidateFields) {
      const knownId = knownFieldIds?.get(field)
      if (knownId !== undefined) {
        ids.add(knownId)
        continue
      }
      toLookup.push(field)
    }
    if (toLookup.length) {
      const lookedUp = await deps.lookupFieldIds(executor, toLookup, options)
      for (const id of lookedUp.values()) ids.add(id)
    }
    return Array.from(ids)
  }

  const writeCompactRecordToTable = async (
    db: SearchTokenDbExecutor,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    input: LogicalRecordWriteInput,
    options: { skipUnchangedCompare: boolean },
  ): Promise<void> => {
    const rawRecordId = String(input.recordId)
    if (!isSearchTokenUuid(rawRecordId)) {
      input.onNonUuidSkip?.(input.entityType)
      return
    }
    input.assertCompactPolicy?.()
    const recordId = normalizeSearchTokenUuid(rawRecordId)
    const organizationId = input.organizationId ?? null
    const tenantId = input.tenantId ?? null
    const reader = input.trx ?? db
    const inCallerTx = Boolean(input.trx) || isTransactionalExecutor(reader)
    const scopeDeleteToDocFields = input.scopeDeleteToDocFields === true

    if (!input.tokens.length) {
      if (scopeDeleteToDocFields && !input.docFields.length) {
        return
      }
      const runDelete = async (executor: SearchTokenDbExecutor): Promise<void> => {
        await acquireShadowLock(executor, input.entityType, recordId)
        const entityTypeId = await deps.lookupEntityTypeId(executor, input.entityType, {
          bypassNegativeCache: true,
          inCallerTx: true,
        })
        if (entityTypeId === null) return
        let includeFieldIds: number[] | null = null
        let excludeFieldIds: number[] | null = null
        if (scopeDeleteToDocFields) {
          if (!input.docFields.length) return
          includeFieldIds = await resolveCompactDeleteFieldIds(executor, input.compactDeleteCandidateFields, undefined, {
            inCallerTx: true,
          })
          if (!includeFieldIds.length) return
        } else if (input.preservedFields.length > 0) {
          const preservedMap = await deps.lookupFieldIds(executor, input.preservedFields, { inCallerTx: true })
          if (preservedMap.size > 0) {
            excludeFieldIds = Array.from(new Set(preservedMap.values()))
          }
        }
        let deleteQuery = applyNullableScope(
          applyNullableScope(
            (executor as any)
              .deleteFrom(targetTable)
              .where('entity_type', '=', entityTypeId),
            'organization_id',
            organizationId,
          ),
          'tenant_id',
          tenantId,
        ).where('entity_id', '=', recordId)
        if (scopeDeleteToDocFields) {
          if (!includeFieldIds?.length) return
          deleteQuery = deleteQuery.where('field', 'in', includeFieldIds)
        } else if (excludeFieldIds?.length) {
          deleteQuery = deleteQuery.where('field', 'not in', excludeFieldIds)
        }
        await deleteQuery.execute()
      }

      if (input.trx) await runDelete(input.trx)
      else await runReadCommittedTransaction(db, runDelete)
      return
    }

    const writeKeySet = await host.resolveWriteKeySet(
      { tenantId },
      input.keyDeps,
      { entityType: input.entityType },
    )

    const entityTypeId = await deps.ensureEntityTypeId(reader, input.entityType, { inCallerTx })
    const fieldsNeeded = Array.from(new Set(input.tokens.map((item) => item.field)))
    const fieldIds = await deps.ensureFieldIds(reader, fieldsNeeded, { inCallerTx })

    const rows: CompactSearchTokenRow[] = []
    const seen = new Set<string>()
    for (const { field, token, domain } of input.tokens) {
      const fieldId = fieldIds.get(field)
      if (fieldId === undefined) continue
      const keyMaterial = domain === 'encrypted' ? writeKeySet.encrypted : writeKeySet.plaintext
      const { hash, keyVersion } = host.hashSearchToken(token, keyMaterial)
      const dedupeKey = `${fieldId}|${hash}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      rows.push({
        token_hash: hash,
        tenant_id: tenantId,
        organization_id: organizationId,
        entity_id: recordId,
        entity_type: entityTypeId,
        field: fieldId,
        key_version: keyVersion,
      })
    }

    const writeRows = async (executor: SearchTokenDbExecutor): Promise<void> => {
      await acquireShadowLock(executor, input.entityType, recordId)
      let includeFieldIds: number[] | null = null
      let excludeFieldIds: number[] | null = null
      if (scopeDeleteToDocFields) {
        includeFieldIds = await resolveCompactDeleteFieldIds(
          executor,
          input.compactDeleteCandidateFields,
          fieldIds,
          { inCallerTx: true },
        )
      } else if (input.preservedFields.length > 0) {
        const preservedMap = await deps.lookupFieldIds(executor, input.preservedFields, { inCallerTx: true })
        if (preservedMap.size > 0) {
          excludeFieldIds = Array.from(new Set(preservedMap.values()))
        }
      }

      if (!options.skipUnchangedCompare) {
        if (scopeDeleteToDocFields && !includeFieldIds?.length) {
          if (!rows.length) {
            debug('record.skip', { entityType: input.entityType, recordId, tokenCount: 0 })
            return
          }
        } else {
          const scopeCompactQuery = (query: any): any => {
            let scoped = applyNullableScope(
              applyNullableScope(
                query.where('entity_type', '=', entityTypeId),
                'organization_id',
                organizationId,
              ),
              'tenant_id',
              tenantId,
            ).where('entity_id', '=', recordId)
            if (scopeDeleteToDocFields) {
              scoped = scoped.where('field', 'in', includeFieldIds!)
            } else if (excludeFieldIds?.length) {
              scoped = scoped.where('field', 'not in', excludeFieldIds)
            }
            return scoped
          }

          const stored = await scopeCompactQuery(
            (executor as any).selectFrom(targetTable).select(['field', 'token_hash', 'key_version']),
          )
            .limit(rows.length + 1)
            .execute()
          const unchanged = (stored as any[]).length === rows.length && (
            rows.length === 0
            || tallyEquals(
              tallyOf(rows, compactTokenSignature),
              tallyOf(stored as any[], compactTokenSignature),
            )
          )
          if (unchanged) {
            debug('record.skip', { entityType: input.entityType, recordId, tokenCount: rows.length })
            return
          }
        }
      }

      if (!scopeDeleteToDocFields || includeFieldIds?.length) {
        let deleteQuery = applyNullableScope(
          applyNullableScope(
            (executor as any)
              .deleteFrom(targetTable)
              .where('entity_type', '=', entityTypeId),
            'organization_id',
            organizationId,
          ),
          'tenant_id',
          tenantId,
        ).where('entity_id', '=', recordId)
        if (scopeDeleteToDocFields) {
          deleteQuery = deleteQuery.where('field', 'in', includeFieldIds!)
        } else if (excludeFieldIds?.length) {
          deleteQuery = deleteQuery.where('field', 'not in', excludeFieldIds)
        }
        await deleteQuery.execute()
      }
      if (!rows.length) return
      const payloads = rows.map((row) => ({ ...row, created_at: sql`now()` }))
      for (const batch of chunk(payloads, INSERT_BATCH_SIZE)) {
        await (executor as any).insertInto(targetTable).values(batch).execute()
      }
    }

    if (input.trx) {
      await writeRows(input.trx)
      return
    }
    await runReadCommittedTransaction(db, writeRows)
  }

  const replaceLegacyRecord = async (
    db: SearchTokenDbExecutor,
    input: LogicalRecordWriteInput,
  ): Promise<void> => {
    const rows = input.legacyRows ?? input.buildLegacyRows?.() ?? []
    const organizationId = input.organizationId ?? null
    const tenantId = input.tenantId ?? null
    const recordId = String(input.recordId)
    const docFields = input.docFields

    const scopeTokenQuery = (query: any): any => {
      let scoped = applyNullableScope(
        applyNullableScope(
          query.where('entity_type', '=', input.entityType),
          'organization_id',
          organizationId,
        ),
        'tenant_id',
        tenantId,
      ).where('entity_id', '=', recordId)
      if (docFields.length) {
        scoped = scoped.where('field', 'in', Array.from(docFields))
      }
      return scoped
    }

    const reader = input.trx ?? db
    const storedCountRows = await scopeTokenQuery(
      (reader as any).selectFrom('search_tokens').select(sql<number>`count(*)`.as('token_count')),
    ).execute()
    const storedCount = Number((storedCountRows as any[])[0]?.token_count ?? 0)

    let unchanged = storedCount === rows.length
    if (unchanged && rows.length) {
      const stored = await scopeTokenQuery(
        (reader as any).selectFrom('search_tokens').select(['field', 'token_hash', 'token']),
      )
        .limit(rows.length)
        .execute()
      unchanged = tallyEquals(
        tallyOf(rows, legacyTokenSignature),
        tallyOf(stored as any[], legacyTokenSignature),
      )
    }
    if (unchanged) {
      debug('record.skip', { entityType: input.entityType, recordId, tokenCount: rows.length })
      return
    }

    const writeTokens = async (executor: SearchTokenDbExecutor): Promise<void> => {
      let deleteQuery = applyNullableScope(
        applyNullableScope(
          (executor as any)
            .deleteFrom('search_tokens')
            .where('entity_type', '=', input.entityType),
          'organization_id',
          organizationId,
        ),
        'tenant_id',
        tenantId,
      )
      if (docFields.length) {
        deleteQuery = deleteQuery.where((eb: any) => eb.or(
          docFields.map((field) => eb.and([
            eb('entity_id', '=', recordId),
            eb('field', '=', field),
          ])),
        ))
      } else {
        deleteQuery = deleteQuery.where('entity_id', '=', recordId)
      }
      await deleteQuery.execute()
      if (!rows.length) return
      const payloads = rows.map((row) => ({ ...row, created_at: sql`now()` }))
      for (const batch of chunk(payloads, INSERT_BATCH_SIZE)) {
        await (executor as any).insertInto('search_tokens').values(batch).execute()
      }
    }

    if (input.trx) {
      await writeTokens(input.trx)
      return
    }
    await runInTransactionIfNeeded(db, writeTokens)
  }

  const replaceForRecord = async (
    db: SearchTokenDbExecutor,
    input: LogicalRecordWriteInput,
  ): Promise<void> => {
    const executor = input.trx ?? db
    const inCallerTx = Boolean(input.trx) || isTransactionalExecutor(executor)
    await deps.withStorageModeRetry(executor as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode === 'compact_v2') {
        await writeCompactRecordToTable(db, 'search_tokens', input, {
          skipUnchangedCompare: false,
        })
        return
      }

      await replaceLegacyRecord(db, input)

      if (mode === 'legacy_v1_with_shadow') {
        await writeCompactRecordToTable(db, 'search_tokens_v2', input, {
          skipUnchangedCompare: true,
        })
      }
    }, { inCallerTx })
  }

  const deleteCompactRecordFromTable = async (
    executor: SearchTokenDbExecutor,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    input: LogicalRecordDeleteInput,
    useShadowLock: boolean,
    inCallerTx = true,
  ): Promise<void> => {
    const rawRecordId = String(input.recordId)
    if (!isSearchTokenUuid(rawRecordId)) {
      input.onNonUuidSkip?.(input.entityType)
      return
    }
    const recordId = normalizeSearchTokenUuid(rawRecordId)
    if (useShadowLock) {
      await acquireShadowLock(executor, input.entityType, recordId)
    }
    const entityTypeId = await deps.lookupEntityTypeId(executor, input.entityType, {
      bypassNegativeCache: true,
      inCallerTx,
    })
    if (entityTypeId === null) return
    const organizationId = input.organizationId ?? null
    const tenantId = input.tenantId ?? null
    let deleteQuery = (executor as any)
      .deleteFrom(targetTable)
      .where('entity_type', '=', entityTypeId)
      .where('entity_id', '=', recordId)
    if (!input.anyOrganization) {
      deleteQuery = applyNullableScope(deleteQuery, 'organization_id', organizationId)
    }
    deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', tenantId)
    await deleteQuery.execute()
  }

  const deleteForRecord = async (
    db: SearchTokenDbExecutor,
    input: LogicalRecordDeleteInput,
  ): Promise<void> => {
    const organizationId = input.organizationId ?? null
    const tenantId = input.tenantId ?? null
    const executor = input.trx ?? db
    const inCallerTx = Boolean(input.trx) || isTransactionalExecutor(executor)

    await deps.withStorageModeRetry(executor as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode === 'compact_v2') {
        if (!isSearchTokenUuid(String(input.recordId))) {
          input.onNonUuidSkip?.(input.entityType)
          return
        }
        const remove = (trx: SearchTokenDbExecutor) =>
          deleteCompactRecordFromTable(trx, 'search_tokens', input, true, true)
        if (input.trx) await remove(input.trx)
        else await runReadCommittedTransaction(db, remove)
        return
      }

      let deleteQuery = (executor as any)
        .deleteFrom('search_tokens')
        .where('entity_type', '=', input.entityType)
        .where('entity_id', '=', String(input.recordId))
      if (!input.anyOrganization) {
        deleteQuery = applyNullableScope(deleteQuery, 'organization_id', organizationId)
      }
      deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', tenantId)
      await deleteQuery.execute()

      if (mode === 'legacy_v1_with_shadow') {
        const recordId = String(input.recordId)
        if (!isSearchTokenUuid(recordId)) {
          input.onNonUuidSkip?.(input.entityType)
          return
        }
        const remove = (trx: SearchTokenDbExecutor) =>
          deleteCompactRecordFromTable(trx, 'search_tokens_v2', input, true, true)
        if (input.trx) await remove(input.trx)
        else await runReadCommittedTransaction(db, remove)
      }
    }, { inCallerTx })
  }

  const writeCompactBatchToTable = async (
    db: SearchTokenDbExecutor,
    targetTable: 'search_tokens' | 'search_tokens_v2',
    entries: readonly LogicalBatchRecordEntry[],
    options: {
      preservedRecordCount: number
      useShadowLock: boolean
      skipUnchangedCompare: boolean
      scopeDeleteToDocFields: boolean
      inCallerTx: boolean
      policyChecked?: boolean
      preResolvedKeySets?: ReadonlyMap<string, SearchTokenKeySet>
      onNonUuidSkip?: (entityType: string) => void
    },
  ): Promise<void> => {
    const validEntries = entries.filter((entry) => {
      if (!isSearchTokenUuid(String(entry.recordId))) {
        options.onNonUuidSkip?.(entry.entityType)
        return false
      }
      if (options.scopeDeleteToDocFields && entry.docFields.length === 0) {
        return false
      }
      return true
    })
    if (!validEntries.length) return

    if (!options.policyChecked) {
      for (const entry of validEntries) {
        entry.assertCompactPolicy?.()
      }
    }

    const entityType = validEntries[0]!.entityType
    const scopeKey = (org: string | null, tenant: string | null) => `${org ?? '__null__'}|${tenant ?? '__null__'}`

    type CompactScopeBucket = {
      organizationId: string | null
      tenantId: string | null
      ids: Set<string>
      docFields: string[] | null
    }

    const buildCompactScopeBuckets = (knownFieldIds?: ReadonlyMap<string, number>) => {
      const recordEntries = new Map<string, {
        organizationId: string | null
        tenantId: string | null
        id: string
        fields: Set<string> | null
      }>()
      for (const entry of validEntries) {
        const organizationId = entry.organizationId ?? null
        const tenantId = entry.tenantId ?? null
        const normalizedId = normalizeSearchTokenUuid(String(entry.recordId))
        const recKey = `${scopeKey(organizationId, tenantId)}|${normalizedId}`
        let rec = recordEntries.get(recKey)
        if (!rec) {
          rec = {
            organizationId,
            tenantId,
            id: normalizedId,
            fields: options.scopeDeleteToDocFields ? new Set<string>() : null,
          }
          recordEntries.set(recKey, rec)
        }
        if (options.scopeDeleteToDocFields && rec.fields) {
          const candidateSet = new Set(entry.compactDeleteCandidateFields)
          for (const field of entry.docFields) {
            if (knownFieldIds?.has(field) || candidateSet.has(field)) {
              rec.fields.add(field)
            }
          }
        }
      }

      const buckets = new Map<string, CompactScopeBucket>()
      const allIds = new Set<string>()
      for (const rec of recordEntries.values()) {
        const sortedFields = rec.fields ? Array.from(rec.fields).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : null
        const bucketKey = sortedFields
          ? `${scopeKey(rec.organizationId, rec.tenantId)}|${JSON.stringify(sortedFields)}`
          : scopeKey(rec.organizationId, rec.tenantId)
        const bucket = buckets.get(bucketKey) ?? {
          organizationId: rec.organizationId,
          tenantId: rec.tenantId,
          ids: new Set<string>(),
          docFields: sortedFields,
        }
        bucket.ids.add(rec.id)
        allIds.add(rec.id)
        buckets.set(bucketKey, bucket)
      }
      return { buckets, allIds }
    }

    const resolveBucketIncludeFieldIds = async (
      executor: SearchTokenDbExecutor,
      buckets: ReadonlyMap<string, CompactScopeBucket>,
      knownFieldIds?: ReadonlyMap<string, number>,
      resolveOptions?: { inCallerTx?: boolean },
    ): Promise<Map<string, number[]>> => {
      const result = new Map<string, number[]>()
      if (!options.scopeDeleteToDocFields) return result
      const toLookup = new Set<string>()
      for (const bucket of buckets.values()) {
        for (const field of bucket.docFields ?? []) {
          if (!knownFieldIds?.has(field)) toLookup.add(field)
        }
      }
      const lookedUp = toLookup.size > 0
        ? await deps.lookupFieldIds(executor, Array.from(toLookup), resolveOptions)
        : new Map<string, number>()
      for (const [bucketKey, bucket] of buckets.entries()) {
        const ids = new Set<number>()
        for (const field of bucket.docFields ?? []) {
          const id = knownFieldIds?.get(field) ?? lookedUp.get(field)
          if (id !== undefined) ids.add(id)
        }
        result.set(bucketKey, Array.from(ids))
      }
      return result
    }

    const hasAnyTokens = validEntries.some((entry) => entry.tokens.length > 0)
    if (!hasAnyTokens) {
      const { buckets: emptyBuckets, allIds } = buildCompactScopeBuckets()
      if (options.scopeDeleteToDocFields) {
        let hasAnyCandidateField = false
        for (const bucket of emptyBuckets.values()) {
          if (bucket.docFields && bucket.docFields.length > 0) {
            hasAnyCandidateField = true
            break
          }
        }
        if (!hasAnyCandidateField) return
      }
      const lockIds = options.scopeDeleteToDocFields
        ? Array.from(emptyBuckets.values()).flatMap((bucket) => (bucket.docFields?.length ? Array.from(bucket.ids) : []))
        : Array.from(allIds)
      const runEmptyDelete = async (executor: SearchTokenDbExecutor): Promise<void> => {
        const emptyDeleteInTx = options.useShadowLock || options.inCallerTx
        if (options.useShadowLock) {
          await acquireShadowLocks(executor, entityType, lockIds)
        }
        const entityTypeId = await deps.lookupEntityTypeId(executor, entityType, {
          bypassNegativeCache: true,
          inCallerTx: emptyDeleteInTx,
        })
        if (entityTypeId === null) return
        const includeFieldIdsByBucket = await resolveBucketIncludeFieldIds(executor, emptyBuckets, undefined, {
          inCallerTx: emptyDeleteInTx,
        })
        for (const [bucketKey, bucket] of emptyBuckets.entries()) {
          const ids = Array.from(bucket.ids)
          if (!ids.length) continue
          const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
          if (options.scopeDeleteToDocFields && !includeFieldIds?.length) continue
          let deleteQuery = (executor as any)
            .deleteFrom(targetTable)
            .where('entity_type', '=', entityTypeId)
          deleteQuery = applyNullableScope(deleteQuery, 'organization_id', bucket.organizationId)
          deleteQuery = applyNullableScope(deleteQuery, 'tenant_id', bucket.tenantId)
          deleteQuery = deleteQuery.where('entity_id', 'in', ids)
          if (options.scopeDeleteToDocFields) {
            deleteQuery = deleteQuery.where('field', 'in', includeFieldIds!)
          }
          await deleteQuery.execute()
        }
      }
      if (options.useShadowLock) {
        await runReadCommittedTransaction(db, runEmptyDelete, { inCallerTx: options.inCallerTx })
      } else {
        await runEmptyDelete(db)
      }
      return
    }

    const tenantKeySets = new Map<string, SearchTokenKeySet>()
    const activeEntries: Array<{
      entry: LogicalBatchRecordEntry
      writeKeySet: SearchTokenKeySet
    }> = []

    for (const entry of validEntries) {
      if (!entry.tokens.length) continue
      const tenantId = entry.tenantId ?? null
      const tenantKeyCacheKey = tenantId ?? '__null__'
      let writeKeySet = tenantKeySets.get(tenantKeyCacheKey) ?? options.preResolvedKeySets?.get(`${entityType}|${tenantKeyCacheKey}`)
      if (!writeKeySet) {
        writeKeySet = await host.resolveWriteKeySet(
          { tenantId },
          entry.keyDeps,
          { entityType },
        )
      }
      tenantKeySets.set(tenantKeyCacheKey, writeKeySet)
      activeEntries.push({ entry, writeKeySet })
    }
    if (!activeEntries.length) return

    const entityTypeId = await deps.ensureEntityTypeId(db, entityType, { inCallerTx: options.inCallerTx })
    const allFields = new Set<string>()
    for (const { entry } of activeEntries) {
      for (const tokenEntry of entry.tokens) allFields.add(tokenEntry.field)
    }
    const fieldIds = await deps.ensureFieldIds(db, allFields, { inCallerTx: options.inCallerTx })

    const rows: CompactSearchTokenRow[] = []
    for (const { entry, writeKeySet } of activeEntries) {
      const recordId = normalizeSearchTokenUuid(String(entry.recordId))
      const organizationId = entry.organizationId ?? null
      const tenantId = entry.tenantId ?? null
      const seen = new Set<string>()
      for (const { field, token, domain } of entry.tokens) {
        const fieldId = fieldIds.get(field)
        if (fieldId === undefined) continue
        const keyMaterial = domain === 'encrypted' ? writeKeySet.encrypted : writeKeySet.plaintext
        const { hash, keyVersion } = host.hashSearchToken(token, keyMaterial)
        const dedupeKey = `${fieldId}|${hash}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        rows.push({
          token_hash: hash,
          tenant_id: tenantId,
          organization_id: organizationId,
          entity_id: recordId,
          entity_type: entityTypeId,
          field: fieldId,
          key_version: keyVersion,
        })
      }
    }

    const { buckets: scopeBuckets, allIds: allEntityIds } = buildCompactScopeBuckets(fieldIds)

    const recordKeyOf = (row: CompactSearchTokenRow) =>
      `${scopeKey(row.organization_id ?? null, row.tenant_id ?? null)}|${normalizeSearchTokenUuid(String(row.entity_id))}`
    const builtTally = options.skipUnchangedCompare
      ? null
      : tallyTokenRows(rows, recordKeyOf, compactTokenSignature)

    await runReadCommittedTransaction(db, async (trx) => {
      if (options.useShadowLock) {
        await acquireShadowLocks(trx, entityType, allEntityIds)
      }

      const includeFieldIdsByBucket = await resolveBucketIncludeFieldIds(trx, scopeBuckets, fieldIds, {
        inCallerTx: true,
      })

      const changedIdsByBucket = new Map<string, Set<string>>()
      if (options.skipUnchangedCompare) {
        for (const [bucketKey, bucket] of scopeBuckets.entries()) {
          changedIdsByBucket.set(bucketKey, new Set(bucket.ids))
        }
      } else {
        for (const [bucketKey, bucket] of scopeBuckets.entries()) {
          const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
          const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
          if (options.scopeDeleteToDocFields && !includeFieldIds?.length) {
            const changed = new Set<string>()
            for (const id of bucket.ids) {
              const tally = builtTally!.get(`${recordScopeKey}|${id}`)
              if (tally && tally.size > 0) changed.add(id)
            }
            changedIdsByBucket.set(bucketKey, changed)
            continue
          }

          const ids = Array.from(bucket.ids)
          const builtCountById = new Map<string, number>()
          for (const id of ids) {
            let total = 0
            const tally = builtTally!.get(`${recordScopeKey}|${id}`)
            if (tally) for (const count of tally.values()) total += count
            builtCountById.set(id, total)
          }

          let countQuery = applyNullableScope(
            applyNullableScope(
              (trx as any)
                .selectFrom(targetTable)
                .select(['entity_id', sql<number>`count(*)`.as('token_count')])
                .where('entity_type', '=', entityTypeId),
              'organization_id',
              bucket.organizationId,
            ),
            'tenant_id',
            bucket.tenantId,
          ).where('entity_id', 'in', ids)
          if (options.scopeDeleteToDocFields) {
            countQuery = countQuery.where('field', 'in', includeFieldIds!)
          }
          const storedCounts = await countQuery
            .groupBy('entity_id')
            .execute()

          const storedCountById = new Map<string, number>()
          for (const row of storedCounts as any[]) {
            storedCountById.set(normalizeSearchTokenUuid(String(row.entity_id)), Number(row.token_count))
          }

          const changed = new Set<string>()
          const contentCandidates = ids.filter((id) => {
            const builtCount = builtCountById.get(id) ?? 0
            if ((storedCountById.get(id) ?? 0) !== builtCount) {
              changed.add(id)
              return false
            }
            return builtCount > 0
          })

          if (contentCandidates.length) {
            const rowBudget = contentCandidates.reduce((sum, id) => sum + (builtCountById.get(id) ?? 0), 0)
            let storedQuery = applyNullableScope(
              applyNullableScope(
                (trx as any)
                  .selectFrom(targetTable)
                  .select(['entity_id', 'field', 'token_hash', 'key_version'])
                  .where('entity_type', '=', entityTypeId),
                'organization_id',
                bucket.organizationId,
              ),
              'tenant_id',
              bucket.tenantId,
            ).where('entity_id', 'in', contentCandidates)
            if (options.scopeDeleteToDocFields) {
              storedQuery = storedQuery.where('field', 'in', includeFieldIds!)
            }
            const stored = await storedQuery
              .limit(rowBudget)
              .execute()
            const storedTally = tallyTokenRows(
              stored as any[],
              (row) => normalizeSearchTokenUuid(String(row.entity_id)),
              compactTokenSignature,
            )
            for (const id of contentCandidates) {
              if (!tallyEquals(builtTally!.get(`${recordScopeKey}|${id}`), storedTally.get(id))) changed.add(id)
            }
          }
          changedIdsByBucket.set(bucketKey, changed)
        }
      }

      const changedRecordKeys = new Set<string>()
      for (const [bucketKey, changed] of changedIdsByBucket.entries()) {
        const bucket = scopeBuckets.get(bucketKey)!
        const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
        for (const id of changed) {
          changedRecordKeys.add(`${recordScopeKey}|${id}`)
        }
      }
      debug('batch.skip', {
        entityType,
        recordCount: validEntries.length,
        changedCount: changedRecordKeys.size,
        preservedCiphertextRecordCount: options.preservedRecordCount,
      })
      if (!changedRecordKeys.size) return

      for (const [bucketKey, bucket] of scopeBuckets.entries()) {
        const changed = changedIdsByBucket.get(bucketKey)
        if (!changed?.size) continue
        const includeFieldIds = includeFieldIdsByBucket.get(bucketKey)
        if (options.scopeDeleteToDocFields && !includeFieldIds?.length) continue
        let deleteQuery = applyNullableScope(
          applyNullableScope(
            (trx as any)
              .deleteFrom(targetTable)
              .where('entity_type', '=', entityTypeId),
            'organization_id',
            bucket.organizationId,
          ),
          'tenant_id',
          bucket.tenantId,
        ).where('entity_id', 'in', Array.from(changed))
        if (options.scopeDeleteToDocFields) {
          deleteQuery = deleteQuery.where('field', 'in', includeFieldIds!)
        }
        await deleteQuery.execute()
      }
      const payloadWithTimestamps = rows
        .filter((row) => changedRecordKeys.has(recordKeyOf(row)))
        .map((row) => ({ ...row, created_at: sql`now()` }))
      for (const batch of chunk(payloadWithTimestamps, INSERT_BATCH_SIZE)) {
        await (trx as any).insertInto(targetTable).values(batch).execute()
      }
    }, { inCallerTx: options.inCallerTx })
  }

  const replaceLegacyBatch = async (
    db: SearchTokenDbExecutor,
    entries: readonly LogicalBatchRecordEntry[],
    preservedRecordCount: number,
    scopeDeleteToDocFields: boolean,
    inCallerTx: boolean,
  ): Promise<void> => {
    const effectiveEntries = scopeDeleteToDocFields
      ? entries.filter((entry) => entry.docFields.length > 0)
      : entries
    const entityType = effectiveEntries[0]?.entityType
    if (!entityType) return

    const scopeKey = (org: string | null, tenant: string | null) => `${org ?? '__null__'}|${tenant ?? '__null__'}`
    const recordEntries = new Map<string, {
      organizationId: string | null
      tenantId: string | null
      id: string
      fields: Set<string> | null
    }>()
    for (const entry of effectiveEntries) {
      const org = entry.organizationId ?? null
      const tenant = entry.tenantId ?? null
      const id = String(entry.recordId)
      const recKey = `${scopeKey(org, tenant)}|${id}`
      let rec = recordEntries.get(recKey)
      if (!rec) {
        rec = {
          organizationId: org,
          tenantId: tenant,
          id,
          fields: scopeDeleteToDocFields ? new Set<string>() : null,
        }
        recordEntries.set(recKey, rec)
      }
      if (scopeDeleteToDocFields && rec.fields) {
        for (const field of entry.docFields) rec.fields.add(field)
      }
    }

    const scopeBuckets = new Map<string, {
      organizationId: string | null
      tenantId: string | null
      ids: Set<string>
      docFields: string[] | null
    }>()
    for (const rec of recordEntries.values()) {
      const sortedFields = rec.fields ? Array.from(rec.fields).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : null
      const bucketKey = sortedFields
        ? `${scopeKey(rec.organizationId, rec.tenantId)}|${JSON.stringify(sortedFields)}`
        : scopeKey(rec.organizationId, rec.tenantId)
      const bucket = scopeBuckets.get(bucketKey) ?? {
        organizationId: rec.organizationId,
        tenantId: rec.tenantId,
        ids: new Set<string>(),
        docFields: sortedFields,
      }
      bucket.ids.add(rec.id)
      scopeBuckets.set(bucketKey, bucket)
    }

    const rows: LogicalLegacyTokenRow[] = effectiveEntries.flatMap((entry) =>
      Array.from(entry.legacyRows ?? entry.buildLegacyRows?.() ?? []),
    )
    if (!rows.length) {
      await runInTransactionIfNeeded(db, async (trx) => {
        for (const bucket of scopeBuckets.values()) {
          const ids = Array.from(bucket.ids)
          if (!ids.length) continue
          if (scopeDeleteToDocFields && !bucket.docFields?.length) continue
          let deleteQuery = applyNullableScope(
            applyNullableScope(
              (trx as any)
                .deleteFrom('search_tokens')
                .where('entity_type', '=', entityType),
              'organization_id',
              bucket.organizationId,
            ),
            'tenant_id',
            bucket.tenantId,
          ).where('entity_id', 'in', ids)
          if (scopeDeleteToDocFields) {
            deleteQuery = deleteQuery.where('field', 'in', bucket.docFields!)
          }
          await deleteQuery.execute()
        }
      }, { inCallerTx })
      return
    }

    const recordKeyOf = (row: LogicalLegacyTokenRow) =>
      `${scopeKey(row.organization_id ?? null, row.tenant_id ?? null)}|${String(row.entity_id)}`
    const builtTally = tallyTokenRows(rows, recordKeyOf, legacyTokenSignature)

    const changedIdsByBucket = new Map<string, Set<string>>()
    for (const [bucketKey, bucket] of scopeBuckets.entries()) {
      const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
      const ids = Array.from(bucket.ids)
      const builtCountById = new Map<string, number>()
      for (const id of ids) {
        let total = 0
        const tally = builtTally.get(`${recordScopeKey}|${id}`)
        if (tally) for (const count of tally.values()) total += count
        builtCountById.set(id, total)
      }

      let countQuery = applyNullableScope(
        applyNullableScope(
          (db as any)
            .selectFrom('search_tokens')
            .select(['entity_id', sql<number>`count(*)`.as('token_count')])
            .where('entity_type', '=', entityType),
          'organization_id',
          bucket.organizationId,
        ),
        'tenant_id',
        bucket.tenantId,
      ).where('entity_id', 'in', ids)
      if (scopeDeleteToDocFields) {
        countQuery = countQuery.where('field', 'in', bucket.docFields!)
      }
      const storedCounts = await countQuery
        .groupBy('entity_id')
        .execute()
      const storedCountById = new Map<string, number>()
      for (const row of storedCounts as any[]) {
        storedCountById.set(String(row.entity_id), Number(row.token_count))
      }

      const changed = new Set<string>()
      const contentCandidates = ids.filter((id) => {
        const builtCount = builtCountById.get(id) ?? 0
        if ((storedCountById.get(id) ?? 0) !== builtCount) {
          changed.add(id)
          return false
        }
        return builtCount > 0
      })

      if (contentCandidates.length) {
        const rowBudget = contentCandidates.reduce((sum, id) => sum + (builtCountById.get(id) ?? 0), 0)
        let storedQuery = applyNullableScope(
          applyNullableScope(
            (db as any)
              .selectFrom('search_tokens')
              .select(['entity_id', 'field', 'token_hash', 'token'])
              .where('entity_type', '=', entityType),
            'organization_id',
            bucket.organizationId,
          ),
          'tenant_id',
          bucket.tenantId,
        ).where('entity_id', 'in', contentCandidates)
        if (scopeDeleteToDocFields) {
          storedQuery = storedQuery.where('field', 'in', bucket.docFields!)
        }
        const stored = await storedQuery
          .limit(rowBudget)
          .execute()
        const storedTally = tallyTokenRows(stored as any[], (row) => String(row.entity_id), legacyTokenSignature)
        for (const id of contentCandidates) {
          if (!tallyEquals(builtTally.get(`${recordScopeKey}|${id}`), storedTally.get(id))) changed.add(id)
        }
      }
      changedIdsByBucket.set(bucketKey, changed)
    }

    const changedRecordKeys = new Set<string>()
    for (const [bucketKey, changed] of changedIdsByBucket.entries()) {
      const bucket = scopeBuckets.get(bucketKey)!
      const recordScopeKey = scopeKey(bucket.organizationId, bucket.tenantId)
      for (const id of changed) changedRecordKeys.add(`${recordScopeKey}|${id}`)
    }
    debug('batch.skip', {
      entityType,
      recordCount: effectiveEntries.length,
      changedCount: changedRecordKeys.size,
      preservedCiphertextRecordCount: preservedRecordCount,
    })
    if (!changedRecordKeys.size) return

    await runInTransactionIfNeeded(db, async (trx) => {
      for (const [bucketKey, bucket] of scopeBuckets.entries()) {
        const changed = changedIdsByBucket.get(bucketKey)
        if (!changed?.size) continue
        if (scopeDeleteToDocFields && !bucket.docFields?.length) continue
        let deleteQuery = applyNullableScope(
          applyNullableScope(
            (trx as any)
              .deleteFrom('search_tokens')
              .where('entity_type', '=', entityType),
            'organization_id',
            bucket.organizationId,
          ),
          'tenant_id',
          bucket.tenantId,
        ).where('entity_id', 'in', Array.from(changed))
        if (scopeDeleteToDocFields) {
          deleteQuery = deleteQuery.where('field', 'in', bucket.docFields!)
        }
        await deleteQuery.execute()
      }
      const payloadWithTimestamps = rows
        .filter((row) => changedRecordKeys.has(recordKeyOf(row)))
        .map((row) => ({ ...row, created_at: sql`now()` }))
      for (const batch of chunk(payloadWithTimestamps, INSERT_BATCH_SIZE)) {
        await (trx as any).insertInto('search_tokens').values(batch).execute()
      }
    }, { inCallerTx })
  }

  const replaceForBatch = async (
    db: SearchTokenDbExecutor,
    input: LogicalBatchWriteInput,
  ): Promise<void> => {
    const executor = input.trx ?? db
    const inCallerTx = Boolean(input.trx) || isTransactionalExecutor(executor)
    const scopeDeleteToDocFields = input.scopeDeleteToDocFields === true
    const preservedRecordCount = input.preservedRecordCount ?? 0

    const excludedBuckets = new Map<string, {
      entityType: string
      organizationId: string | null
      tenantId: string | null
      ids: Set<string>
    }>()
    for (const record of input.excludedRecords) {
      const organizationId = record.organizationId ?? null
      const tenantId = record.tenantId ?? null
      const key = JSON.stringify([record.entityType, organizationId, tenantId])
      const bucket = excludedBuckets.get(key) ?? {
        entityType: record.entityType,
        organizationId,
        tenantId,
        ids: new Set<string>(),
      }
      bucket.ids.add(String(record.recordId))
      excludedBuckets.set(key, bucket)
    }

    const byEntity = new Map<string, LogicalBatchRecordEntry[]>()
    for (const entry of input.records) {
      const list = byEntity.get(entry.entityType) ?? []
      list.push(entry)
      byEntity.set(entry.entityType, list)
    }
    const orderedEntityGroups = Array.from(byEntity.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, group]) => group)

    await deps.withStorageModeRetry(executor as unknown as SearchTokenProbeExecutor, async (mode) => {
      // When running inside a caller-owned transaction, validate compact policies and
      // pre-resolve write key sets first, then acquire every shadow lock across
      // excludedRecords and all entityType groups in one hash-sorted call so concurrent
      // multi-entity batches with reversed entity orders cannot deadlock on advisory locks
      // and cold KMS/policy failures never leave advisory locks held across a SAVEPOINT.
      const preLocked = inCallerTx && (mode === 'compact_v2' || mode === 'legacy_v1_with_shadow')
      const preResolvedKeySets = new Map<string, SearchTokenKeySet>()
      if (preLocked) {
        for (const group of orderedEntityGroups) {
          for (const entry of group) {
            if (!isSearchTokenUuid(String(entry.recordId))) continue
            if (scopeDeleteToDocFields && entry.docFields.length === 0) continue
            entry.assertCompactPolicy?.()
          }
        }
        for (const group of orderedEntityGroups) {
          for (const entry of group) {
            if (!isSearchTokenUuid(String(entry.recordId))) continue
            if (scopeDeleteToDocFields && entry.docFields.length === 0) continue
            if (!entry.tokens.length) continue
            const tenantId = entry.tenantId ?? null
            const cacheKey = `${entry.entityType}|${tenantId ?? '__null__'}`
            if (preResolvedKeySets.has(cacheKey)) continue
            const writeKeySet = await host.resolveWriteKeySet(
              { tenantId },
              entry.keyDeps,
              { entityType: entry.entityType },
            )
            preResolvedKeySets.set(cacheKey, writeKeySet)
          }
        }
        const allLockKeys = collectBatchShadowLockKeys(excludedBuckets, byEntity, scopeDeleteToDocFields)
        if (allLockKeys.length > 0) {
          await acquireShadowLockKeys(executor, allLockKeys)
        }
      }

      if (excludedBuckets.size) {
        await runReadCommittedTransaction(executor, async (trx) => {
          const compactTargetTable: 'search_tokens' | 'search_tokens_v2' | null =
            mode === 'compact_v2'
              ? 'search_tokens'
              : mode === 'legacy_v1_with_shadow'
                ? 'search_tokens_v2'
                : null
          const compactByEntityType = new Map<string, {
            entityType: string
            allUuidIds: Set<string>
            buckets: Array<{ organizationId: string | null; tenantId: string | null; uuidIds: string[] }>
          }>()
          for (const bucket of excludedBuckets.values()) {
            if (mode !== 'compact_v2') {
              await applyNullableScope(
                applyNullableScope(
                  (trx as any)
                    .deleteFrom('search_tokens')
                    .where('entity_type', '=', bucket.entityType),
                  'organization_id',
                  bucket.organizationId,
                ),
                'tenant_id',
                bucket.tenantId,
              )
                .where('entity_id', 'in', Array.from(bucket.ids))
                .execute()
            }

            if (compactTargetTable !== null) {
              const uuidIds = Array.from(bucket.ids)
                .filter((id) => isSearchTokenUuid(id))
                .map((id) => normalizeSearchTokenUuid(id))
              if (!uuidIds.length) continue
              let entry = compactByEntityType.get(bucket.entityType)
              if (!entry) {
                entry = { entityType: bucket.entityType, allUuidIds: new Set(), buckets: [] }
                compactByEntityType.set(bucket.entityType, entry)
              }
              for (const id of uuidIds) entry.allUuidIds.add(id)
              entry.buckets.push({
                organizationId: bucket.organizationId,
                tenantId: bucket.tenantId,
                uuidIds,
              })
            }
          }

          if (compactTargetTable !== null && compactByEntityType.size > 0) {
            const orderedEntries = Array.from(compactByEntityType.values()).sort(
              (a, b) => (a.entityType < b.entityType ? -1 : a.entityType > b.entityType ? 1 : 0),
            )
            if (!preLocked) {
              const allLockKeys: string[] = []
              for (const entry of orderedEntries) {
                for (const id of entry.allUuidIds) {
                  allLockKeys.push(`om:st:${entry.entityType}:${id}`)
                }
              }
              if (allLockKeys.length > 0) {
                await acquireShadowLockKeys(trx, allLockKeys)
              }
            }
            for (const entry of orderedEntries) {
              const entityTypeId = await deps.lookupEntityTypeId(trx, entry.entityType, {
                bypassNegativeCache: true,
                inCallerTx: true,
              })
              if (entityTypeId === null) continue
              for (const bucket of entry.buckets) {
                await applyNullableScope(
                  applyNullableScope(
                    (trx as any)
                      .deleteFrom(compactTargetTable)
                      .where('entity_type', '=', entityTypeId),
                    'organization_id',
                    bucket.organizationId,
                  ),
                  'tenant_id',
                  bucket.tenantId,
                )
                  .where('entity_id', 'in', bucket.uuidIds)
                  .execute()
              }
            }
          }
        }, { inCallerTx })
      }

      if (!orderedEntityGroups.length) return

      if (mode === 'compact_v2') {
        for (const group of orderedEntityGroups) {
          await writeCompactBatchToTable(executor, 'search_tokens', group, {
            preservedRecordCount,
            useShadowLock: !preLocked,
            skipUnchangedCompare: false,
            scopeDeleteToDocFields,
            inCallerTx,
            policyChecked: preLocked,
            preResolvedKeySets: preLocked ? preResolvedKeySets : undefined,
            onNonUuidSkip: input.onNonUuidSkip,
          })
        }
        return
      }

      for (const group of orderedEntityGroups) {
        await replaceLegacyBatch(executor, group, preservedRecordCount, scopeDeleteToDocFields, inCallerTx)
      }

      if (mode === 'legacy_v1_with_shadow') {
        for (const group of orderedEntityGroups) {
          await writeCompactBatchToTable(executor, 'search_tokens_v2', group, {
            preservedRecordCount,
            useShadowLock: !preLocked,
            skipUnchangedCompare: true,
            scopeDeleteToDocFields,
            inCallerTx,
            policyChecked: preLocked,
            preResolvedKeySets: preLocked ? preResolvedKeySets : undefined,
            onNonUuidSkip: input.onNonUuidSkip,
          })
        }
      }
    }, { inCallerTx })
  }

  return {
    replaceForRecord,
    replaceForBatch,
    deleteForRecord,
  }
}
