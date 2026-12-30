import {
  type ExpressionBuilder,
  type RawBuilder,
  sql,
} from 'kysely'
import {
  MAX_BITMASK_WORD_SLOTS,
  buildCompactWordSlotHavingSql,
} from './bitmask'
import type {
  BuildSearchTokensSubqueryResult,
  LogicalCrossSourceLookupInput,
  LogicalTokenLookupInput,
  PrepareSearchTokenReadInput,
  SearchTokenDbExecutor,
  SearchTokenDynamicExpressionBuilder,
  SearchTokenExclusionInput,
  SearchTokenHostCallbacks,
  SearchTokenKeyDeps,
  SearchTokenLookupResult,
  SearchTokenMultiFieldSubqueryInput,
  SearchTokenOrganizationScope,
  SearchTokenPredicateInput,
  SearchTokenProbeExecutor,
  SearchTokenReadContext,
  SearchTokenScope,
  SearchTokenStorageMode,
  SearchTokenSubqueryInput,
} from './types'

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i
const UUID_TEXT_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const AGGREGATE_SEARCH_FIELD = 'search_text'
const CROSS_TENANT_KEY_RESOLUTION_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  let failed = false
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failed) {
        const current = nextIndex
        if (current >= items.length) return
        nextIndex += 1
        try {
          results[current] = await worker(items[current]!, current)
        } catch (error) {
          failed = true
          throw error
        }
      }
    }),
  )
  return results
}

function assertValidSqlIdentifier(identifier: string, label: string): string {
  if (typeof identifier !== 'string' || !SQL_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`[internal] Invalid SQL identifier for ${label}: ${String(identifier)}`)
  }
  return identifier
}

function isExplicitEmptyOrganizationScope(scope: SearchTokenScope | undefined): boolean {
  return scope?.organizationId === undefined
    && Array.isArray(scope?.organizationIds)
    && scope.organizationIds.length === 0
}

function resolveOrganizationIds(scope: SearchTokenScope | undefined): string[] | null {
  return scope?.organizationId === undefined && scope?.organizationIds && scope.organizationIds.length > 0
    ? Array.from(scope.organizationIds)
    : null
}

function appendOrganizationPredicates(
  predicates: RawBuilder<boolean>[],
  columnRef: RawBuilder<unknown>,
  scope: SearchTokenScope | undefined,
  orgIds: string[] | null,
): void {
  if (scope?.organizationId !== undefined) {
    predicates.push(
      scope.organizationId === null
        ? sql<boolean>`${columnRef} is null`
        : sql<boolean>`${columnRef} = ${scope.organizationId}`,
    )
  } else if (orgIds) {
    predicates.push(sql<boolean>`${columnRef} = any(${sql.val(orgIds)}::uuid[])`)
  }
}

export function buildCompactWordSlotCaseSql(
  hashColumnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
): RawBuilder<number> {
  if (hashesByWord.length === 0) return sql<number>`null::integer`
  const whenClauses = hashesByWord.map((wordHashes, wordIndex) =>
    wordHashes.length === 1
      ? sql`when ${hashColumnRef} = ${sql.val(wordHashes[0])}::bigint then ${wordIndex}::integer`
      : sql`when ${hashColumnRef} = any(${sql.val(Array.from(wordHashes))}::bigint[]) then ${wordIndex}::integer`,
  )
  return sql<number>`case ${sql.join(whenClauses, sql` `)} end`
}

export function buildCompactMultiWordHavingSql(
  hashColumnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
  isMultiKey: boolean,
): RawBuilder<boolean> {
  if (hashesByWord.length <= MAX_BITMASK_WORD_SLOTS) {
    const slotCase = buildCompactWordSlotCaseSql(hashColumnRef, hashesByWord)
    return buildCompactWordSlotHavingSql(sql`(${slotCase})`, hashesByWord.length)
  }
  if (!isMultiKey) {
    return sql<boolean>`count(distinct ${hashColumnRef}) >= ${hashesByWord.length}`
  }
  const slotCase = buildCompactWordSlotCaseSql(hashColumnRef, hashesByWord)
  return sql<boolean>`count(distinct (${slotCase})) >= ${hashesByWord.length}`
}

function isSingleOrganization(
  organizationIdColumn: string | null,
  organizationScope?: SearchTokenOrganizationScope | null,
): boolean {
  return organizationIdColumn === null
    || (!!organizationScope && organizationScope.ids.length + (organizationScope.includeNull ? 1 : 0) === 1)
}

function buildUncorrelatedExclusion(
  organizationIdColumn: string | null,
  organizationScope: SearchTokenOrganizationScope | null | undefined,
  columns: { recordId: RawBuilder<unknown>; entityId: RawBuilder<unknown> },
  filters: RawBuilder<boolean>,
  having: RawBuilder<boolean> | null,
): RawBuilder<boolean> {
  const groupBy = (grouping: RawBuilder<unknown>) => (having ? sql`group by ${grouping} having ${having}` : sql``)
  return isSingleOrganization(organizationIdColumn, organizationScope)
    ? sql<boolean>`not (${columns.recordId} in (
        select ${columns.entityId} from search_tokens
        where ${filters}
        ${groupBy(sql`entity_id`)}
      ))`
    : sql<boolean>`not ((${columns.recordId} || '|' || coalesce(${sql.ref(organizationIdColumn!)}::text, '')) in (
        select ${columns.entityId} || '|' || coalesce(organization_id::text, '') from search_tokens
        where ${filters}
        ${groupBy(sql`entity_id, organization_id`)}
      ))`
}

export function createPostgresReadService(
  host: SearchTokenHostCallbacks,
  deps: {
    detectStorageMode: (db: SearchTokenProbeExecutor, opts?: { forceRefresh?: boolean }) => Promise<SearchTokenStorageMode>
    withStorageModeRetry: <T>(
      db: SearchTokenProbeExecutor,
      operation: (mode: SearchTokenStorageMode) => Promise<T>,
    ) => Promise<T>
    lookupEntityTypeId: (
      db: SearchTokenDbExecutor,
      entityType: string,
      options?: { bypassNegativeCache?: boolean },
    ) => Promise<number | null>
    lookupEntityTypeIds: (db: SearchTokenDbExecutor, entityTypes: Iterable<string>) => Promise<Map<string, number>>
    lookupFieldIds: (db: SearchTokenDbExecutor, fields: Iterable<string>) => Promise<Map<string, number>>
  },
) {
  const resolveCompactFieldFilterIds = async (
    db: SearchTokenDbExecutor,
    scopedFields: readonly string[],
  ): Promise<{ mode: 'all' } | { mode: 'none' } | { mode: 'ids'; ids: number[] }> => {
    if (!scopedFields.length || scopedFields.includes(AGGREGATE_SEARCH_FIELD)) {
      return { mode: 'all' }
    }
    const fieldMap = await deps.lookupFieldIds(db, scopedFields)
    const ids = Array.from(new Set(fieldMap.values()))
    if (!ids.length) return { mode: 'none' }
    return { mode: 'ids', ids }
  }

  const fetchNextCrossTenantPage = async (params: {
    db: SearchTokenDbExecutor
    entityTypePredicate: RawBuilder<boolean>
    scope: SearchTokenScope | undefined
    orgIds: string[] | null
    cursor: string | null
    pageSize: number
  }): Promise<string[]> => {
    const predicates: RawBuilder<boolean>[] = [
      params.entityTypePredicate,
      sql<boolean>`tenant_id is not null`,
    ]
    appendOrganizationPredicates(predicates, sql.ref('organization_id'), params.scope, params.orgIds)
    if (params.cursor !== null) {
      predicates.push(sql<boolean>`tenant_id > ${params.cursor}::uuid`)
    }
    const tenantRows = await sql<{ tenant_id: string | null }>`
      select distinct tenant_id
      from search_tokens
      where ${sql.join(predicates, sql` and `)}
      order by tenant_id asc
      limit ${params.pageSize}
    `.execute(params.db)

    return tenantRows.rows
      .map((row) => (typeof row.tenant_id === 'string' && row.tenant_id.length > 0 ? row.tenant_id : null))
      .filter((id): id is string => id !== null)
  }

  const hasAuthorizedNullTenantTokens = async (params: {
    db: SearchTokenDbExecutor
    entityTypePredicate: RawBuilder<boolean>
    scope: SearchTokenScope | undefined
    orgIds: string[] | null
  }): Promise<boolean> => {
    const predicates: RawBuilder<boolean>[] = [
      params.entityTypePredicate,
      sql<boolean>`tenant_id is null`,
    ]
    appendOrganizationPredicates(predicates, sql.ref('organization_id'), params.scope, params.orgIds)
    const probe = await sql`
      select 1
      from search_tokens
      where ${sql.join(predicates, sql` and `)}
      limit 1
    `.execute(params.db)
    return probe.rows.length > 0
  }

  const buildCrossTenantUnnestVectors = async (
    tenantIds: readonly string[],
    tokens: readonly string[],
    keyDeps: SearchTokenKeyDeps | undefined,
  ): Promise<{ vTenantIds: string[]; vTokenHashes: string[]; vWordSlots: number[]; maxWordSlots: number }> => {
    const vTenantIds: string[] = []
    const vTokenHashes: string[] = []
    const vWordSlots: number[] = []
    let maxWordSlots = tokens.length
    const resolvedByTenant = await mapWithConcurrency(
      tenantIds,
      CROSS_TENANT_KEY_RESOLUTION_CONCURRENCY,
      async (tenantId) => {
        const readKeys = await host.resolveReadKeys({ tenantId }, keyDeps, {
          updateScopeWarmCache: false,
        })
        const { hashesByWord } = host.hashSearchTokenCandidates(tokens, readKeys)
        return { tenantId, hashesByWord }
      },
    )
    for (const { tenantId, hashesByWord } of resolvedByTenant) {
      if (hashesByWord.length > maxWordSlots) maxWordSlots = hashesByWord.length
      for (let wordSlot = 0; wordSlot < hashesByWord.length; wordSlot += 1) {
        for (const hash of hashesByWord[wordSlot]!) {
          vTenantIds.push(tenantId)
          vTokenHashes.push(hash)
          vWordSlots.push(wordSlot)
        }
      }
    }
    return { vTenantIds, vTokenHashes, vWordSlots, maxWordSlots }
  }

  const findCompactEntityIdsCrossTenant = async (params: {
    db: SearchTokenDbExecutor
    entityTypeId: number
    fieldFilter: { mode: 'all' } | { mode: 'ids'; ids: number[] }
    tokens: readonly string[]
    scope: SearchTokenScope | undefined
    pageSize: number
    keyDeps?: SearchTokenKeyDeps
  }): Promise<string[]> => {
    const entityTypePredicate = sql<boolean>`entity_type = ${params.entityTypeId}`
    const orgIds = resolveOrganizationIds(params.scope)
    const matchedIds = new Set<string>()

    const buildFieldPredicates = (): RawBuilder<boolean>[] => {
      if (params.fieldFilter.mode === 'all') return []
      if (params.fieldFilter.ids.length === 1) {
        return [sql<boolean>`st.field = ${params.fieldFilter.ids[0]}`]
      }
      return [sql<boolean>`st.field = any(${sql.val(params.fieldFilter.ids)}::int[])`]
    }

    let cursor: string | null = null
    while (true) {
      const pageTenants = await fetchNextCrossTenantPage({
        db: params.db,
        entityTypePredicate,
        scope: params.scope,
        orgIds,
        cursor,
        pageSize: params.pageSize,
      })
      if (!pageTenants.length) break

      const { vTenantIds, vTokenHashes, vWordSlots, maxWordSlots } = await buildCrossTenantUnnestVectors(
        pageTenants,
        params.tokens,
        params.keyDeps,
      )

      if (vTenantIds.length > 0) {
        const predicates: RawBuilder<boolean>[] = [
          sql<boolean>`st.entity_type = ${params.entityTypeId}`,
          ...buildFieldPredicates(),
        ]
        appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), params.scope, orgIds)
        const pageSql = params.tokens.length === 1
          ? sql<{ entity_id: unknown }>`
              select distinct st.entity_id::text as entity_id
              from search_tokens st
              inner join unnest(
                ${sql.val(vTenantIds)}::uuid[],
                ${sql.val(vTokenHashes)}::bigint[],
                ${sql.val(vWordSlots)}::integer[]
              ) as v(tenant_id, token_hash, word_slot)
                on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
              where ${sql.join(predicates, sql` and `)}
            `
          : sql<{ entity_id: unknown }>`
              select distinct st.entity_id::text as entity_id
              from search_tokens st
              inner join unnest(
                ${sql.val(vTenantIds)}::uuid[],
                ${sql.val(vTokenHashes)}::bigint[],
                ${sql.val(vWordSlots)}::integer[]
              ) as v(tenant_id, token_hash, word_slot)
                on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
              where ${sql.join(predicates, sql` and `)}
              group by st.tenant_id, st.entity_id
              having ${buildCompactWordSlotHavingSql(sql`v.word_slot`, params.tokens.length, maxWordSlots)}
            `
        const pageResult = await pageSql.execute(params.db)
        for (const row of pageResult.rows) {
          if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
            matchedIds.add(row.entity_id)
          }
        }
      }

      if (pageTenants.length < params.pageSize) break
      const nextCursor = pageTenants[pageTenants.length - 1]!
      if (nextCursor === cursor) break
      cursor = nextCursor
    }

    const hasNullTenant = await hasAuthorizedNullTenantTokens({
      db: params.db,
      entityTypePredicate,
      scope: params.scope,
      orgIds,
    })
    if (hasNullTenant) {
      const readKeys = await host.resolveReadKeys({ tenantId: null }, params.keyDeps)
      const { allHashes, hashesByWord } = host.hashSearchTokenCandidates(params.tokens, readKeys)
      if (allHashes.length > 0) {
        const predicates: RawBuilder<boolean>[] = [
          sql<boolean>`st.tenant_id is null`,
          sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
          sql<boolean>`st.entity_type = ${params.entityTypeId}`,
          ...buildFieldPredicates(),
        ]
        appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), params.scope, orgIds)
        const isMultiKey = readKeys.length > 1
        const nullSql = params.tokens.length === 1
          ? sql<{ entity_id: unknown }>`
              select distinct st.entity_id::text as entity_id
              from search_tokens st
              where ${sql.join(predicates, sql` and `)}
            `
          : sql<{ entity_id: unknown }>`
              select st.entity_id::text as entity_id
              from search_tokens st
              where ${sql.join(predicates, sql` and `)}
              group by st.entity_id
              having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, isMultiKey)}
            `
        const nullResult = await nullSql.execute(params.db)
        for (const row of nullResult.rows) {
          if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
            matchedIds.add(row.entity_id)
          }
        }
      }
    }

    return Array.from(matchedIds)
  }

  const prepareReadContext = async (
    db: SearchTokenDbExecutor,
    input: PrepareSearchTokenReadInput,
  ): Promise<SearchTokenReadContext> => {
    const storageMode = await deps.detectStorageMode(db as unknown as SearchTokenProbeExecutor)
    if (storageMode !== 'compact_v2') {
      return {
        storageMode,
        entityTypeIds: new Map(),
        fieldIds: new Map(),
        readKeys: [],
      }
    }
    const fieldsToLookup: string[] = []
    for (const field of input.fields) {
      if (field && field !== AGGREGATE_SEARCH_FIELD) fieldsToLookup.push(field)
    }
    const [readKeys, entityTypeIds, fieldIds] = await Promise.all([
      host.resolveReadKeys({ tenantId: input.tenantId }, input.keyDeps),
      deps.lookupEntityTypeIds(db, input.entityTypes),
      fieldsToLookup.length
        ? deps.lookupFieldIds(db, fieldsToLookup)
        : Promise.resolve(new Map<string, number>()),
    ])
    return {
      storageMode,
      entityTypeIds,
      fieldIds,
      readKeys,
    }
  }

  const buildPositiveSubqueryForFields = (
    dynamicEb: SearchTokenDynamicExpressionBuilder,
    input: Omit<SearchTokenSubqueryInput, 'field'>,
    rawFields: readonly string[],
  ): BuildSearchTokensSubqueryResult => {
    const { alias, entity, tenantId, organizationScope, applyOrganizationScope, readContext } = input
    const requestedFields = Array.from(
      new Set(rawFields.filter((candidate) => typeof candidate === 'string' && candidate.length > 0)),
    )
    if (!requestedFields.length) return { kind: 'never' }
    const isAggregateField = requestedFields.includes(AGGREGATE_SEARCH_FIELD)

    if (readContext?.storageMode === 'compact_v2') {
      const entityTypeId = readContext.entityTypeIds.get(entity)
      if (entityTypeId === undefined) return { kind: 'never' }
      const resolvedFieldIds = isAggregateField
        ? null
        : Array.from(
            new Set(
              requestedFields
                .map((candidate) => readContext.fieldIds.get(candidate))
                .filter((id): id is number => id !== undefined),
            ),
          )
      if (resolvedFieldIds !== null && !resolvedFieldIds.length) return { kind: 'never' }
      const normalizedTokens = input.tokens ?? []
      if (!normalizedTokens.length || !readContext.readKeys.length) return { kind: 'never' }
      const { allHashes, hashesByWord } = host.hashSearchTokenCandidates(normalizedTokens, readContext.readKeys)
      if (!allHashes.length) return { kind: 'never' }

      const recordIdIsUuid = input.recordIdIsUuid === true
      let sub: any = dynamicEb
        .selectFrom(`search_tokens as ${alias}`)
        .select(recordIdIsUuid ? `${alias}.entity_id` : sql<string>`${sql.ref(`${alias}.entity_id`)}::text`.as('entity_id'))
        .where(`${alias}.entity_type`, '=', entityTypeId)
        .where(sql<boolean>`${sql.ref(`${alias}.token_hash`)} = any(${sql.val(allHashes)}::bigint[])`)

      if (resolvedFieldIds !== null) {
        sub = resolvedFieldIds.length === 1
          ? sub.where(`${alias}.field`, '=', resolvedFieldIds[0])
          : sub.where(sql<boolean>`${sql.ref(`${alias}.field`)} = any(${sql.val(resolvedFieldIds)}::int[])`)
      }

      if (tenantId !== undefined) {
        sub = tenantId === null
          ? sub.where(`${alias}.tenant_id`, 'is', null)
          : sub.where(`${alias}.tenant_id`, '=', tenantId)
      }
      if (organizationScope) {
        sub = applyOrganizationScope(sub, `${alias}.organization_id`, organizationScope)
      }

      if (hashesByWord.length === 1) {
        sub = sub.distinct()
      } else {
        const isMultiField = resolvedFieldIds !== null && resolvedFieldIds.length > 1
        sub = sub
          .groupBy(isMultiField ? [`${alias}.entity_id`, `${alias}.field`] : `${alias}.entity_id`)
          .having(
            buildCompactMultiWordHavingSql(
              sql.ref(`${alias}.token_hash`),
              hashesByWord,
              readContext.readKeys.length > 1,
            ),
          )
      }

      return { kind: 'subquery', subquery: sub, recordIdIsUuid }
    }

    if (!input.legacyHashes.length) return { kind: 'never' }
    const isMultiLegacyField = !isAggregateField && requestedFields.length > 1
    let sub: any = dynamicEb
      .selectFrom(`search_tokens as ${alias}`)
      .select(`${alias}.entity_id`)
      .where(`${alias}.entity_type`, '=', entity)
      .where(`${alias}.token_hash`, 'in', Array.from(input.legacyHashes))
      .groupBy(isMultiLegacyField ? [`${alias}.entity_id`, `${alias}.field`] : `${alias}.entity_id`)
      .having(sql<boolean>`count(distinct ${sql.ref(`${alias}.token_hash`)}) >= ${input.legacyHashes.length}`)
    if (!isAggregateField) {
      sub = isMultiLegacyField
        ? sub.where(`${alias}.field`, 'in', requestedFields)
        : sub.where(`${alias}.field`, '=', requestedFields[0])
    }
    if (tenantId !== undefined) {
      sub = tenantId === null
        ? sub.where(`${alias}.tenant_id`, 'is', null)
        : sub.where(`${alias}.tenant_id`, '=', tenantId)
    }
    if (organizationScope) {
      sub = applyOrganizationScope(sub, `${alias}.organization_id`, organizationScope)
    }
    return { kind: 'subquery', subquery: sub, recordIdIsUuid: false }
  }

  const buildPositiveSubquery = (
    eb: ExpressionBuilder<any, any>,
    input: SearchTokenSubqueryInput,
  ): BuildSearchTokensSubqueryResult =>
    buildPositiveSubqueryForFields(
      eb as unknown as SearchTokenDynamicExpressionBuilder,
      input,
      [input.field],
    )

  const buildMultiFieldPositiveSubquery = (
    eb: SearchTokenDynamicExpressionBuilder,
    input: SearchTokenMultiFieldSubqueryInput,
  ): BuildSearchTokensSubqueryResult =>
    buildPositiveSubqueryForFields(eb, input, input.fields)

  const buildPositivePredicate = (
    eb: ExpressionBuilder<any, any>,
    input: SearchTokenPredicateInput,
  ): RawBuilder<boolean> => {
    const built = buildPositiveSubquery(eb, input)
    if (built.kind === 'never') return sql<boolean>`false`
    return built.recordIdIsUuid
      ? sql<boolean>`${sql.ref(input.recordIdColumn)} in ${built.subquery}`
      : sql<boolean>`${sql.ref(input.recordIdColumn)}::text in ${built.subquery}`
  }

  const buildExclusionPredicate = (input: SearchTokenExclusionInput): RawBuilder<boolean> => {
    const {
      expression,
      entity,
      field,
      tokens,
      legacyHashes,
      recordIdColumn,
      recordIdIsUuid,
      organizationIdColumn,
      tenantId,
      organizationScope,
      readContext,
    } = input
    if (!tokens.length) return sql<boolean>`false`

    const tenantPredicate = tenantId === null
      ? sql<boolean>`tenant_id is null`
      : sql<boolean>`tenant_id = ${tenantId}`
    const orgMatchPredicate = organizationIdColumn
      ? sql<boolean>`organization_id is not distinct from ${sql.ref(organizationIdColumn)}`
      : sql<boolean>`organization_id is null`
    const organization = !organizationScope
      ? sql<boolean>`true`
      : organizationScope.ids.length
        ? organizationScope.includeNull
          ? sql<boolean>`(organization_id in (${sql.join(organizationScope.ids)}) or organization_id is null)`
          : sql<boolean>`organization_id in (${sql.join(organizationScope.ids)})`
        : organizationScope.includeNull ? sql<boolean>`organization_id is null` : sql<boolean>`false`
    const nullOrgOnly = organizationIdColumn === null ? sql`and organization_id is null` : sql``

    if (readContext?.storageMode === 'compact_v2') {
      const entityTypeId = readContext.entityTypeIds.get(entity)
      if (entityTypeId === undefined) return sql<boolean>`false`
      const isAggregateField = field === AGGREGATE_SEARCH_FIELD
      const fieldId = isAggregateField ? null : readContext.fieldIds.get(field)
      if (!isAggregateField && fieldId === undefined) return sql<boolean>`false`
      const readKeys = readContext.readKeys
      if (!readKeys.length) return sql<boolean>`false`
      const { allHashes, hashesByWord } = host.hashSearchTokenCandidates(tokens, readKeys)
      if (!allHashes.length) return sql<boolean>`false`

      const fieldPredicate = fieldId !== null
        ? sql<boolean>`and field = ${fieldId}`
        : sql``
      const recordIdRef = sql.ref(recordIdColumn)
      const entityIdMatch = recordIdIsUuid
        ? sql<boolean>`entity_id = ${recordIdRef}`
        : sql<boolean>`entity_id = (case when ${recordIdRef}::text ~ ${UUID_TEXT_PATTERN} then ${recordIdRef}::text::uuid else null::uuid end)`
      const scope = sql<boolean>`entity_type = ${entityTypeId}
        and ${entityIdMatch}
        ${fieldPredicate}
        and ${tenantPredicate}
        and ${orgMatchPredicate}`
      const matchFilters = sql<boolean>`entity_type = ${entityTypeId}
        ${fieldPredicate}
        and ${tenantPredicate}
        ${nullOrgOnly}
        and entity_id is not null
        and ${organization}
        and token_hash = any(${sql.val(allHashes)}::bigint[])`
      const exclusion = buildUncorrelatedExclusion(
        organizationIdColumn,
        organizationScope,
        recordIdIsUuid && isSingleOrganization(organizationIdColumn, organizationScope)
          ? { recordId: sql.ref(recordIdColumn), entityId: sql`entity_id` }
          : { recordId: sql`lower(${sql.ref(recordIdColumn)}::text)`, entityId: sql`entity_id::text` },
        matchFilters,
        tokens.length === 1
          ? null
          : buildCompactMultiWordHavingSql(sql`token_hash`, hashesByWord, readKeys.length > 1),
      )

      return sql<boolean>`${expression} is not null
        and ${sql.ref(recordIdColumn)} is not null
        and exists (select 1 from search_tokens where ${scope} and ${organization})
        and ${exclusion}`
    }

    if (!legacyHashes.length) return sql<boolean>`false`
    const legacyFieldPredicate = field === AGGREGATE_SEARCH_FIELD
      ? sql``
      : sql<boolean>`and field = ${field}`
    const scope = sql<boolean>`entity_type = ${entity}
      and entity_id = ${sql.ref(recordIdColumn)}::text
      ${legacyFieldPredicate}
      and ${tenantPredicate}
      and ${orgMatchPredicate}`
    const matchFilters = sql<boolean>`entity_type = ${entity}
      ${legacyFieldPredicate}
      and ${tenantPredicate}
      ${nullOrgOnly}
      and entity_id is not null
      and ${organization}
      and token_hash in (${sql.join(legacyHashes)})`
    const exclusion = buildUncorrelatedExclusion(
      organizationIdColumn,
      organizationScope,
      { recordId: sql`${sql.ref(recordIdColumn)}::text`, entityId: sql`entity_id` },
      matchFilters,
      sql<boolean>`count(distinct token_hash) >= ${legacyHashes.length}`,
    )
    return sql<boolean>`${expression} is not null
      and ${sql.ref(recordIdColumn)} is not null
      and exists (select 1 from search_tokens where ${scope} and ${organization})
      and ${exclusion}`
  }

  const findEntityIds = async (
    db: SearchTokenDbExecutor,
    input: LogicalTokenLookupInput,
  ): Promise<SearchTokenLookupResult> => {
    const { entityType, tokens, legacyHashes, fields, scope, maxCrossTenantScopes, keyDeps, readScopedIds } = input
    if (isExplicitEmptyOrganizationScope(scope)) {
      return { matched: true, ids: [] }
    }
    if (!tokens.length) {
      return { matched: false, reason: 'no-tokens' }
    }

    const scopedFields = (fields ?? []).filter((field) => typeof field === 'string' && field.length > 0)
    const orgIds = resolveOrganizationIds(scope)
    const readIds = async (statement: Parameters<NonNullable<typeof readScopedIds>>[1], readRows: () => Promise<Array<{ entity_id?: unknown }>>) => {
      const readDirectly = async () => (await readRows())
        .map((row) => row.entity_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      return readScopedIds ? readScopedIds(db, statement, 'entity_id', readDirectly) : readDirectly()
    }

    const ids = await deps.withStorageModeRetry(db as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode !== 'compact_v2') {
        if (!legacyHashes.length) return []
        let builder = (db as any)
          .selectFrom('search_tokens')
          .select('entity_id')
          .where('entity_type', '=', entityType)
          .where('token_hash', 'in', Array.from(legacyHashes))

        const hasLegacyAggregateField = scopedFields.includes(AGGREGATE_SEARCH_FIELD)
        if (!hasLegacyAggregateField) {
          if (scopedFields.length === 1) {
            builder = builder.where('field', '=', scopedFields[0])
          } else if (scopedFields.length > 1) {
            builder = builder.where('field', 'in', Array.from(scopedFields))
          }
        }

        if (scope?.tenantId !== undefined) {
          builder = scope.tenantId === null
            ? builder.where('tenant_id', 'is', null)
            : builder.where('tenant_id', '=', scope.tenantId)
        }

        if (scope?.organizationId !== undefined) {
          builder = scope.organizationId === null
            ? builder.where('organization_id', 'is', null)
            : builder.where('organization_id', '=', scope.organizationId)
        } else if (orgIds) {
          builder = builder.where('organization_id', 'in', orgIds)
        }

        const query = builder
          .groupBy('entity_id')
          .having(sql<boolean>`count(distinct token_hash) >= ${legacyHashes.length}`)
        return readIds(query, () => query.execute())
      }

      const entityTypeId = await deps.lookupEntityTypeId(db, entityType)
      if (entityTypeId === null) return []

      const fieldFilter = await resolveCompactFieldFilterIds(db, scopedFields)
      if (fieldFilter.mode === 'none') return []

      if (scope?.tenantId === undefined) {
        return findCompactEntityIdsCrossTenant({
          db,
          entityTypeId,
          fieldFilter,
          tokens,
          scope,
          pageSize: maxCrossTenantScopes,
          keyDeps,
        })
      }

      const readKeys = await host.resolveReadKeys({ tenantId: scope.tenantId }, keyDeps)
      const { allHashes, hashesByWord } = host.hashSearchTokenCandidates(tokens, readKeys)
      if (!allHashes.length) return []

      const predicates: RawBuilder<boolean>[] = [
        scope.tenantId === null
          ? sql<boolean>`st.tenant_id is null`
          : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
        sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
        sql<boolean>`st.entity_type = ${entityTypeId}`,
      ]

      if (fieldFilter.mode === 'ids') {
        predicates.push(
          fieldFilter.ids.length === 1
            ? sql<boolean>`st.field = ${fieldFilter.ids[0]}`
            : sql<boolean>`st.field = any(${sql.val(fieldFilter.ids)}::int[])`,
        )
      }

      appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

      const isMultiKey = readKeys.length > 1
      const querySql = tokens.length === 1
        ? sql<{ entity_id: unknown }>`
            select distinct st.entity_id::text as entity_id
            from search_tokens st
            where ${sql.join(predicates, sql` and `)}
          `
        : sql<{ entity_id: unknown }>`
            select st.entity_id::text as entity_id
            from search_tokens st
            where ${sql.join(predicates, sql` and `)}
            group by st.entity_id
            having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, isMultiKey)}
          `

      return readIds(querySql, async () => (await querySql.execute(db)).rows)
    })

    return { matched: true, ids }
  }

  const findEntityIdsAcrossSources = async (
    db: SearchTokenDbExecutor,
    input: LogicalCrossSourceLookupInput,
  ): Promise<SearchTokenLookupResult> => {
    const { sources, tokens, legacyHashes, scope, maxCrossTenantScopes, keyDeps } = input
    if (!sources.length) return { matched: true, ids: [] }
    if (isExplicitEmptyOrganizationScope(scope)) return { matched: true, ids: [] }
    if (!tokens.length) return { matched: false, reason: 'no-tokens' }

    if (sources.length === 1 && !sources[0]!.mapToEntityIds) {
      return findEntityIds(db, {
        entityType: sources[0]!.entityType,
        tokens,
        legacyHashes,
        fields: sources[0]!.fields,
        scope,
        maxCrossTenantScopes,
        keyDeps,
        ...(input.readScopedIds ? { readScopedIds: input.readScopedIds } : {}),
      })
    }

    const normalizedSources = sources.map((source) => ({
      entityType: source.entityType,
      fields: (source.fields ?? []).filter((field) => typeof field === 'string' && field.length > 0),
      mapToEntityIds: source.mapToEntityIds,
    }))

    for (const source of normalizedSources) {
      if (!source.mapToEntityIds) continue
      assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
      assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
      assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
      assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
      assertValidSqlIdentifier(source.mapToEntityIds.organizationColumn ?? 'organization_id', 'organizationColumn')
    }

    const orgIds = resolveOrganizationIds(scope)

    const ids = await deps.withStorageModeRetry(db as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode !== 'compact_v2') {
        if (!legacyHashes.length) return []
        const branches: RawBuilder<unknown>[] = normalizedSources.map((source) => {
          const predicates: RawBuilder<boolean>[] = [
            sql<boolean>`st.entity_type = ${source.entityType}`,
            sql<boolean>`st.token_hash = any(${sql.val(Array.from(legacyHashes))}::text[])`,
          ]

          const hasLegacyAggregateField = source.fields.includes(AGGREGATE_SEARCH_FIELD)
          if (!hasLegacyAggregateField) {
            if (source.fields.length === 1) {
              predicates.push(sql<boolean>`st.field = ${source.fields[0]}`)
            } else if (source.fields.length > 1) {
              predicates.push(sql<boolean>`st.field = any(${sql.val(source.fields)}::text[])`)
            }
          }

          if (scope?.tenantId !== undefined) {
            predicates.push(
              scope.tenantId === null
                ? sql<boolean>`st.tenant_id is null`
                : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
            )
          }

          appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

          if (!source.mapToEntityIds) {
            return sql`select st.entity_id::text as resolved_entity_id, st.token_hash from search_tokens st where ${sql.join(predicates, sql` and `)}`
          }

          const table = assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
          const sourceColumn = assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
          const targetColumn = assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
          const tenantColumn = assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
          const organizationColumn = assertValidSqlIdentifier(
            source.mapToEntityIds.organizationColumn ?? 'organization_id',
            'organizationColumn',
          )

          if (scope?.tenantId !== undefined) {
            predicates.push(
              scope.tenantId === null
                ? sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is null`
                : sql<boolean>`${sql.ref(`m.${tenantColumn}`)} = ${scope.tenantId}`,
            )
          } else {
            predicates.push(sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is not distinct from st.tenant_id`)
          }

          appendOrganizationPredicates(predicates, sql.ref(`m.${organizationColumn}`), scope, orgIds)
          if (organizationColumn) {
            predicates.push(sql<boolean>`${sql.ref(`m.${organizationColumn}`)} is not distinct from st.organization_id`)
          }

          return sql`select ${sql.ref(`m.${targetColumn}`)}::text as resolved_entity_id, st.token_hash from search_tokens st inner join ${sql.table(table)} as m on ${sql.ref(`m.${sourceColumn}`)}::text = st.entity_id where ${sql.join(predicates, sql` and `)}`
        })

        const unionSql = sql.join(branches, sql` union all `)
        const outerSql = legacyHashes.length === 1
          ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${unionSql}) as combined`
          : sql<{ entity_id: unknown }>`select combined.resolved_entity_id as entity_id from (${unionSql}) as combined group by combined.resolved_entity_id having count(distinct combined.token_hash) >= ${legacyHashes.length}`

        const result = await outerSql.execute(db)
        return result.rows
          .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
      }

      const entityTypeIds = await deps.lookupEntityTypeIds(
        db,
        normalizedSources.map((source) => source.entityType),
      )
      const allRequestedFields = new Set<string>()
      for (const source of normalizedSources) {
        if (source.fields.includes(AGGREGATE_SEARCH_FIELD)) continue
        for (const field of source.fields) allRequestedFields.add(field)
      }
      const fieldIdsByName = allRequestedFields.size > 0
        ? await deps.lookupFieldIds(db, allRequestedFields)
        : new Map<string, number>()

      const activeSources: Array<{
        source: (typeof normalizedSources)[number]
        entityTypeId: number
        fieldIds: number[] | null
      }> = []
      for (const source of normalizedSources) {
        const entityTypeId = entityTypeIds.get(source.entityType)
        if (entityTypeId === undefined) continue
        if (!source.fields.length || source.fields.includes(AGGREGATE_SEARCH_FIELD)) {
          activeSources.push({ source, entityTypeId, fieldIds: null })
          continue
        }
        const fieldIds = Array.from(new Set(
          source.fields
            .map((field) => fieldIdsByName.get(field))
            .filter((id): id is number => id !== undefined),
        ))
        if (!fieldIds.length) continue
        activeSources.push({ source, entityTypeId, fieldIds })
      }
      if (!activeSources.length) return []

      if (scope?.tenantId === undefined) {
        const pageSize = maxCrossTenantScopes
        const activeEntityTypeIds = Array.from(new Set(activeSources.map((entry) => entry.entityTypeId)))
        const entityTypePredicate = sql<boolean>`entity_type = any(${sql.val(activeEntityTypeIds)}::smallint[])`
        const matchedIds = new Set<string>()

        const preparedSources = activeSources.map(({ source, entityTypeId, fieldIds }) => {
          const basePredicates: RawBuilder<boolean>[] = [sql<boolean>`st.entity_type = ${entityTypeId}`]
          if (fieldIds) {
            basePredicates.push(
              fieldIds.length === 1
                ? sql<boolean>`st.field = ${fieldIds[0]}`
                : sql<boolean>`st.field = any(${sql.val(fieldIds)}::int[])`,
            )
          }
          appendOrganizationPredicates(basePredicates, sql.ref('st.organization_id'), scope, orgIds)

          const mapped = source.mapToEntityIds
            ? {
                table: assertValidSqlIdentifier(source.mapToEntityIds.table, 'table'),
                sourceColumn: assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn'),
                targetColumn: assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn'),
                tenantColumn: assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn'),
                organizationColumn: assertValidSqlIdentifier(
                  source.mapToEntityIds.organizationColumn ?? 'organization_id',
                  'organizationColumn',
                ),
              }
            : null

          return { basePredicates, mapped }
        })

        let cursor: string | null = null
        while (true) {
          const pageTenants = await fetchNextCrossTenantPage({
            db,
            entityTypePredicate,
            scope,
            orgIds,
            cursor,
            pageSize,
          })
          if (!pageTenants.length) break

          const { vTenantIds, vTokenHashes, vWordSlots, maxWordSlots } = await buildCrossTenantUnnestVectors(
            pageTenants,
            tokens,
            keyDeps,
          )

          if (vTenantIds.length > 0) {
            const pageBranches: RawBuilder<unknown>[] = preparedSources.map(({ basePredicates, mapped }) => {
              const predicates = [...basePredicates]
              if (!mapped) {
                return sql`
                  select st.tenant_id, st.entity_id::text as resolved_entity_id, v.word_slot
                  from search_tokens st
                  inner join unnest(
                    ${sql.val(vTenantIds)}::uuid[],
                    ${sql.val(vTokenHashes)}::bigint[],
                    ${sql.val(vWordSlots)}::integer[]
                  ) as v(tenant_id, token_hash, word_slot)
                    on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
                  where ${sql.join(predicates, sql` and `)}
                `
              }
              predicates.push(sql<boolean>`${sql.ref(`m.${mapped.tenantColumn}`)} = st.tenant_id`)
              appendOrganizationPredicates(predicates, sql.ref(`m.${mapped.organizationColumn}`), scope, orgIds)
              if (mapped.organizationColumn) {
                predicates.push(sql<boolean>`${sql.ref(`m.${mapped.organizationColumn}`)} is not distinct from st.organization_id`)
              }
              return sql`
                select st.tenant_id, ${sql.ref(`m.${mapped.targetColumn}`)}::text as resolved_entity_id, v.word_slot
                from search_tokens st
                inner join unnest(
                  ${sql.val(vTenantIds)}::uuid[],
                  ${sql.val(vTokenHashes)}::bigint[],
                  ${sql.val(vWordSlots)}::integer[]
                ) as v(tenant_id, token_hash, word_slot)
                  on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
                inner join ${sql.table(mapped.table)} as m on ${sql.ref(`m.${mapped.sourceColumn}`)} = st.entity_id
                where ${sql.join(predicates, sql` and `)}
              `
            })

            const pageUnionSql = sql.join(pageBranches, sql` union all `)
            const pageOuterSql = tokens.length === 1
              ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${pageUnionSql}) as combined`
              : sql<{ entity_id: unknown }>`
                  select distinct combined.resolved_entity_id as entity_id
                  from (${pageUnionSql}) as combined
                  group by combined.tenant_id, combined.resolved_entity_id
                  having ${buildCompactWordSlotHavingSql(sql`combined.word_slot`, tokens.length, maxWordSlots)}
                `
            const pageResult = await pageOuterSql.execute(db)
            for (const row of pageResult.rows) {
              if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
                matchedIds.add(row.entity_id)
              }
            }
          }

          if (pageTenants.length < pageSize) break
          const nextCursor = pageTenants[pageTenants.length - 1]!
          if (nextCursor === cursor) break
          cursor = nextCursor
        }

        const hasNullTenant = await hasAuthorizedNullTenantTokens({
          db,
          entityTypePredicate,
          scope,
          orgIds,
        })
        if (hasNullTenant) {
          const nullReadKeys = await host.resolveReadKeys({ tenantId: null }, keyDeps)
          const nullTenantRead = host.hashSearchTokenCandidates(tokens, nullReadKeys)
          if (nullTenantRead.allHashes.length > 0) {
            const nullBranches: RawBuilder<unknown>[] = preparedSources.map(({ basePredicates, mapped }) => {
              const predicates: RawBuilder<boolean>[] = [
                sql<boolean>`st.tenant_id is null`,
                sql<boolean>`st.token_hash = any(${sql.val(nullTenantRead.allHashes)}::bigint[])`,
                ...basePredicates,
              ]
              const wordSlotExpr = tokens.length === 1
                ? sql<number>`0::integer`
                : buildCompactWordSlotCaseSql(sql.ref('st.token_hash'), nullTenantRead.hashesByWord)
              if (!mapped) {
                return sql`
                  select st.entity_id::text as resolved_entity_id, (${wordSlotExpr})::integer as word_slot
                  from search_tokens st
                  where ${sql.join(predicates, sql` and `)}
                `
              }
              predicates.push(sql<boolean>`${sql.ref(`m.${mapped.tenantColumn}`)} is null`)
              appendOrganizationPredicates(predicates, sql.ref(`m.${mapped.organizationColumn}`), scope, orgIds)
              if (mapped.organizationColumn) {
                predicates.push(sql<boolean>`${sql.ref(`m.${mapped.organizationColumn}`)} is not distinct from st.organization_id`)
              }
              return sql`
                select ${sql.ref(`m.${mapped.targetColumn}`)}::text as resolved_entity_id, (${wordSlotExpr})::integer as word_slot
                from search_tokens st
                inner join ${sql.table(mapped.table)} as m on ${sql.ref(`m.${mapped.sourceColumn}`)} = st.entity_id
                where ${sql.join(predicates, sql` and `)}
              `
            })

            const nullUnionSql = sql.join(nullBranches, sql` union all `)
            const nullMaxWordSlots = Math.max(tokens.length, nullTenantRead.hashesByWord.length)
            const nullOuterSql = tokens.length === 1
              ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${nullUnionSql}) as combined`
              : sql<{ entity_id: unknown }>`
                  select combined.resolved_entity_id as entity_id
                  from (${nullUnionSql}) as combined
                  group by combined.resolved_entity_id
                  having ${buildCompactWordSlotHavingSql(sql`combined.word_slot`, tokens.length, nullMaxWordSlots)}
                `
            const nullResult = await nullOuterSql.execute(db)
            for (const row of nullResult.rows) {
              if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
                matchedIds.add(row.entity_id)
              }
            }
          }
        }

        return Array.from(matchedIds)
      }

      const readKeys = await host.resolveReadKeys({ tenantId: scope.tenantId }, keyDeps)
      const { allHashes, hashesByWord } = host.hashSearchTokenCandidates(tokens, readKeys)
      if (!allHashes.length) return []

      const isMultiKey = readKeys.length > 1
      const branches: RawBuilder<unknown>[] = activeSources.map(({ source, entityTypeId, fieldIds }) => {
        const predicates: RawBuilder<boolean>[] = [
          scope.tenantId === null
            ? sql<boolean>`st.tenant_id is null`
            : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
          sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
          sql<boolean>`st.entity_type = ${entityTypeId}`,
        ]

        if (fieldIds) {
          predicates.push(
            fieldIds.length === 1
              ? sql<boolean>`st.field = ${fieldIds[0]}`
              : sql<boolean>`st.field = any(${sql.val(fieldIds)}::int[])`,
          )
        }

        appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

        if (!source.mapToEntityIds) {
          return sql`select st.entity_id::text as resolved_entity_id, st.token_hash from search_tokens st where ${sql.join(predicates, sql` and `)}`
        }

        const table = assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
        const sourceColumn = assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
        const targetColumn = assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
        const tenantColumn = assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
        const organizationColumn = assertValidSqlIdentifier(
          source.mapToEntityIds.organizationColumn ?? 'organization_id',
          'organizationColumn',
        )

        if (scope?.tenantId !== undefined) {
          predicates.push(
            scope.tenantId === null
              ? sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is null`
              : sql<boolean>`${sql.ref(`m.${tenantColumn}`)} = ${scope.tenantId}`,
          )
        }

        appendOrganizationPredicates(predicates, sql.ref(`m.${organizationColumn}`), scope, orgIds)
        if (organizationColumn) {
          predicates.push(sql<boolean>`${sql.ref(`m.${organizationColumn}`)} is not distinct from st.organization_id`)
        }

        return sql`select ${sql.ref(`m.${targetColumn}`)}::text as resolved_entity_id, st.token_hash from search_tokens st inner join ${sql.table(table)} as m on ${sql.ref(`m.${sourceColumn}`)} = st.entity_id where ${sql.join(predicates, sql` and `)}`
      })

      const unionSql = sql.join(branches, sql` union all `)
      const outerSql = tokens.length === 1
        ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${unionSql}) as combined`
        : sql<{ entity_id: unknown }>`
            select combined.resolved_entity_id as entity_id
            from (${unionSql}) as combined
            group by combined.resolved_entity_id
            having ${buildCompactMultiWordHavingSql(sql.ref('combined.token_hash'), hashesByWord, isMultiKey)}
          `

      const result = await outerSql.execute(db)
      return result.rows
        .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    })

    return { matched: true, ids }
  }

  return {
    prepareReadContext,
    buildPositiveSubquery,
    buildMultiFieldPositiveSubquery,
    buildPositivePredicate,
    buildExclusionPredicate,
    findEntityIds,
    findEntityIdsAcrossSources,
  }
}
