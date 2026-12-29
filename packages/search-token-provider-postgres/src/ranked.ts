import { sql, type RawBuilder } from 'kysely'
import {
  acquireShadowLocks,
  isSearchTokenUuid,
  isTransactionalExecutor,
  normalizeSearchTokenUuid,
  runReadCommittedTransaction,
} from './locks'
import type {
  LogicalEntityPurgeInput,
  LogicalRankedSearchInput,
  RankedTokenCandidate,
  SearchTokenDbExecutor,
  SearchTokenHostCallbacks,
  SearchTokenLogicalProjection,
  SearchTokenProbeExecutor,
  SearchTokenStorageMode,
} from './types'

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i
const COMPACT_PURGE_LOCK_BATCH_SIZE = 500
/**
 * Word slots 0..61 stay within strictly non-negative signed bigint bit positions (1::bigint << 0..61),
 * enabling PostgreSQL HashAggregate via bit_or + bit_count instead of external Sort + GroupAggregate.
 */
const MAX_BITMASK_WORD_SLOTS = 62

function assertSafeSqlIdentifier(value: string, label: string): string {
  if (!SQL_IDENTIFIER_RE.test(value)) {
    throw new Error(`[internal] PostgresSearchTokenProvider: invalid SQL identifier for ${label}: ${value}`)
  }
  return value
}

function buildWordSlotExpr(
  columnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
): RawBuilder<number> {
  if (hashesByWord.length <= 1) return sql<number>`0::integer`
  const whenClauses = hashesByWord.map((wordHashes, idx) =>
    wordHashes.length === 1
      ? sql`when ${columnRef} = ${sql.val(wordHashes[0])}::bigint then ${idx}::integer`
      : sql`when ${columnRef} = any(${sql.val(Array.from(wordHashes))}::bigint[]) then ${idx}::integer`,
  )
  return sql<number>`(case ${sql.join(whenClauses, sql` `)} end)`
}

function buildCompactMatchCountExpr(wordSlotCount: number): RawBuilder<string> {
  if (wordSlotCount <= MAX_BITMASK_WORD_SLOTS) {
    return sql<string>`coalesce(bit_count((bit_or(1::bigint << combined.word_slot))::bit(64)), 0)`
  }
  return sql<string>`count(distinct combined.word_slot)`
}

type TokenMatchRow = {
  entity_type: string
  entity_id: string
  organization_id: string | null
  match_count: string | number | bigint
}

/**
 * Pages single-token matches from the combined postings without ranking them. One token gives
 * every surviving group a match count of 1, so the groups are deduplicated inside a subquery and
 * paged in the stable tie order outside it. `OFFSET 0` keeps the page limit out of the grouped
 * input's plan, so PostgreSQL can still use the tenant/hash index for sparse matches.
 */
async function selectSingleTokenMatches(
  db: SearchTokenDbExecutor,
  input: {
    arms: readonly RawBuilder<unknown>[]
    predicates: readonly RawBuilder<boolean>[]
    limit: number
    offset?: number
  },
): Promise<TokenMatchRow[]> {
  const offsetClause = input.offset !== undefined ? sql` offset ${input.offset}` : sql``
  const result = await sql<TokenMatchRow>`
    select
      matching_records.entity_type as entity_type,
      matching_records.entity_id::text as entity_id,
      matching_records.organization_id as organization_id,
      1::bigint as match_count
    from (
      select
        combined.entity_type as entity_type,
        combined.entity_id as entity_id,
        combined.organization_id as organization_id
      from (${sql.join(input.arms, sql` union all `)}) as combined
      where ${sql.join(input.predicates, sql` and `)}
      group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
      offset 0
    ) as matching_records
    order by matching_records.entity_type, matching_records.entity_id, matching_records.organization_id
    limit ${input.limit}${offsetClause}
  `.execute(db)
  return result.rows
}

export function createPostgresRankedService(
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
    lookupEntityTypeIds: (db: SearchTokenDbExecutor, entityTypes: Iterable<string>) => Promise<Map<string, number>>
    lookupFieldIds: (db: SearchTokenDbExecutor, fields: Iterable<string>) => Promise<Map<string, number>>
  },
) {
  const searchRankedCandidates = async (
    db: SearchTokenDbExecutor,
    input: LogicalRankedSearchInput,
  ): Promise<RankedTokenCandidate[]> => {
    const {
      tenantId,
      organizationIds,
      tokens,
      legacyHashes,
      requestedEntityTypes,
      excludedEntityTypes,
      blockedEntityTypes,
      globalEntityTypes,
      parentSourceArms,
      limit,
      offset,
      keyDeps,
      buildEligibilityPredicate,
      buildIndexDocPredicate,
      buildAccessPredicate,
      fields,
    } = input

    if (organizationIds && organizationIds.length === 0) return []
    if (requestedEntityTypes !== undefined && requestedEntityTypes.length === 0) return []
    if (!tokens.length) return []

    const normalizedFields = fields !== undefined
      ? Array.from(new Set(
          fields
            .map((value) => (typeof value === 'string' ? value.trim() : ''))
            .filter((value) => value.length > 0),
        ))
      : undefined
    if (normalizedFields !== undefined && normalizedFields.length === 0) return []

    const validatedParentArms = parentSourceArms.map((arm) => ({
      profileEntityId: arm.profileEntityId,
      parentEntityId: arm.parentEntityId,
      joinTable: assertSafeSqlIdentifier(arm.joinTable, 'parentSourceArms.joinTable'),
      profileIdColumn: assertSafeSqlIdentifier(arm.profileIdColumn, 'parentSourceArms.profileIdColumn'),
      parentIdColumn: assertSafeSqlIdentifier(arm.parentIdColumn, 'parentSourceArms.parentIdColumn'),
    }))

    const blockedSet = new Set<string>(blockedEntityTypes)
    const globalTypes = new Set<string>(globalEntityTypes)
    const singleToken = tokens.length === 1

    const rows = await deps.withStorageModeRetry(db as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode !== 'compact_v2') {
        if (!legacyHashes.length) return []
        if (validatedParentArms.length > 0) {
          const legacyArms: RawBuilder<unknown>[] = []
          const directPredicates: RawBuilder<boolean>[] = [
            sql<boolean>`st.token_hash = any(${sql.val(Array.from(legacyHashes))}::text[])`,
          ]
          if (globalEntityTypes.length === 0) {
            directPredicates.push(sql<boolean>`st.tenant_id = ${tenantId}`)
          } else {
            directPredicates.push(sql<boolean>`(
              st.tenant_id = ${tenantId}
              or (st.tenant_id is null and st.entity_type = any(${sql.val(Array.from(globalEntityTypes))}::text[]))
            )`)
          }
          if (organizationIds) {
            if (globalEntityTypes.length === 0) {
              directPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
            } else {
              directPredicates.push(sql<boolean>`(
                st.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])
                or (st.organization_id is null and st.tenant_id is null and st.entity_type = any(${sql.val(Array.from(globalEntityTypes))}::text[]))
              )`)
            }
          }
          if (requestedEntityTypes?.length) {
            directPredicates.push(sql<boolean>`st.entity_type = any(${sql.val(Array.from(requestedEntityTypes))}::text[])`)
          } else if (excludedEntityTypes.length) {
            directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(Array.from(excludedEntityTypes))}::text[]))`)
          }
          if (blockedEntityTypes.length) {
            directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(Array.from(blockedEntityTypes))}::text[]))`)
          }
          if (normalizedFields !== undefined) {
            directPredicates.push(sql<boolean>`st.field = any(${sql.val(normalizedFields)}::text[])`)
          }
          legacyArms.push(sql`
            select
              st.entity_type as entity_type,
              st.entity_id as entity_id,
              st.organization_id as organization_id,
              st.tenant_id as tenant_id,
              st.token_hash as token_hash
            from search_tokens as st
            where ${sql.join(directPredicates, sql` and `)}
          `)

          for (const arm of validatedParentArms) {
            const parentPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${tenantId}`,
              sql<boolean>`st.entity_type = ${arm.parentEntityId}`,
              sql<boolean>`st.token_hash = any(${sql.val(Array.from(legacyHashes))}::text[])`,
              sql<boolean>`p.tenant_id = ${tenantId}`,
              sql<boolean>`st.organization_id is not distinct from p.organization_id`,
            ]
            if (organizationIds) {
              parentPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
              parentPredicates.push(sql<boolean>`p.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
            }
            if (normalizedFields !== undefined) {
              parentPredicates.push(sql<boolean>`st.field = any(${sql.val(normalizedFields)}::text[])`)
            }
            legacyArms.push(sql`
              select
                ${arm.profileEntityId}::text as entity_type,
                ${sql.ref(`p.${arm.profileIdColumn}`)}::text as entity_id,
                p.organization_id as organization_id,
                p.tenant_id as tenant_id,
                st.token_hash as token_hash
              from search_tokens as st
              inner join ${sql.table(arm.joinTable)} as p
                on ${sql.ref(`p.${arm.parentIdColumn}`)}::text = st.entity_id
              where ${sql.join(parentPredicates, sql` and `)}
            `)
          }

          const combinedProjection: SearchTokenLogicalProjection = {
            entityTypeRef: 'combined.entity_type',
            recordIdRef: 'combined.entity_id',
            organizationIdRef: 'combined.organization_id',
            tenantIdRef: 'combined.tenant_id',
            recordIdIsUuid: false,
          }
          const legacyOuterPredicates: RawBuilder<boolean>[] = [
            buildEligibilityPredicate(combinedProjection),
          ]
          if (blockedEntityTypes.length > 0) {
            legacyOuterPredicates.push(
              sql<boolean>`not (combined.entity_type = any(${sql.val(Array.from(blockedEntityTypes))}::text[]))`,
            )
          }
          if (buildIndexDocPredicate) {
            legacyOuterPredicates.push(buildIndexDocPredicate(combinedProjection))
          }
          if (buildAccessPredicate) {
            legacyOuterPredicates.push(buildAccessPredicate(combinedProjection))
          }
          if (singleToken) {
            return await selectSingleTokenMatches(db, {
              arms: legacyArms,
              predicates: legacyOuterPredicates,
              limit,
              offset,
            })
          }
          const legacyOffsetClause = offset !== undefined ? sql` offset ${offset}` : sql``
          const legacyUnionResult = await sql<{
            entity_type: string
            entity_id: string
            organization_id: string | null
            match_count: string | number
          }>`
            select
              combined.entity_type as entity_type,
              combined.entity_id as entity_id,
              combined.organization_id as organization_id,
              count(distinct combined.token_hash) as match_count
            from (${sql.join(legacyArms, sql` union all `)}) as combined
            where ${sql.join(legacyOuterPredicates, sql` and `)}
            group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
            order by count(distinct combined.token_hash) desc, combined.entity_type, combined.entity_id, combined.organization_id
            limit ${limit}${legacyOffsetClause}
          `.execute(db)
          return legacyUnionResult.rows
        }

        const directProjection: SearchTokenLogicalProjection = {
          entityTypeRef: 'search_tokens.entity_type',
          recordIdRef: 'search_tokens.entity_id',
          organizationIdRef: 'search_tokens.organization_id',
          tenantIdRef: 'search_tokens.tenant_id',
          recordIdIsUuid: false,
        }

        let scopedPostings = (db as any)
          .selectFrom('search_tokens')
          .where('token_hash', 'in', Array.from(legacyHashes))
          .where(buildEligibilityPredicate(directProjection))
          .where((eb: any) => (globalEntityTypes.length === 0
            ? eb('tenant_id', '=', tenantId)
            : eb.or([
                eb('tenant_id', '=', tenantId),
                eb.and([
                  eb('tenant_id', 'is', null),
                  eb('entity_type', 'in', Array.from(globalEntityTypes)),
                ]),
              ])))

        if (blockedEntityTypes.length) {
          scopedPostings = scopedPostings.where((expression: any) =>
            expression('entity_type', 'not in', Array.from(blockedEntityTypes)),
          )
        }

        if (organizationIds) {
          scopedPostings = scopedPostings.where((eb: any) => (globalEntityTypes.length === 0
            ? eb('organization_id', 'in', Array.from(organizationIds))
            : eb.or([
                eb('organization_id', 'in', Array.from(organizationIds)),
                eb.and([
                  eb('organization_id', 'is', null),
                  eb('tenant_id', 'is', null),
                  eb('entity_type', 'in', Array.from(globalEntityTypes)),
                ]),
              ])))
        }

        if (requestedEntityTypes?.length) {
          scopedPostings = scopedPostings.where('entity_type', 'in', Array.from(requestedEntityTypes))
        } else if (excludedEntityTypes.length) {
          scopedPostings = scopedPostings.where('entity_type', 'not in', Array.from(excludedEntityTypes))
        }

        if (normalizedFields !== undefined) {
          scopedPostings = scopedPostings.where('field', 'in', normalizedFields)
        }

        if (buildIndexDocPredicate) {
          scopedPostings = scopedPostings.where(buildIndexDocPredicate(directProjection))
        }

        if (buildAccessPredicate) {
          scopedPostings = scopedPostings.where(buildAccessPredicate(directProjection))
        }

        const groupKeys = ['entity_type', 'entity_id', 'organization_id']
        const grouped = scopedPostings.groupBy(groupKeys)
        const matchCountExpression = sql<string>`count(distinct token_hash)`
        const ranked = singleToken
          ? db
              .selectFrom(grouped.select(groupKeys).offset(0).as('matching_records'))
              .select([...groupKeys, sql<string>`1::bigint`.as('match_count')])
          : grouped
              .select([...groupKeys, matchCountExpression.as('match_count')])
              .orderBy(matchCountExpression, 'desc')

        let queryBuilder = ranked
          .orderBy('entity_type')
          .orderBy('entity_id')
          .orderBy('organization_id')
          .limit(limit)
        if (offset !== undefined) queryBuilder = queryBuilder.offset(offset)

        return await queryBuilder.execute() as TokenMatchRow[]
      }

      let allowedFieldIds: number[] | null = null
      if (normalizedFields !== undefined) {
        const fieldMap = await deps.lookupFieldIds(db, normalizedFields)
        allowedFieldIds = Array.from(new Set(fieldMap.values()))
        if (allowedFieldIds.length === 0) return []
      }
      const compactFieldPredicate = allowedFieldIds !== null
        ? (allowedFieldIds.length === 1
            ? sql<boolean>`st.field = ${allowedFieldIds[0]}::integer`
            : sql<boolean>`st.field = any(${sql.val(allowedFieldIds)}::integer[])`)
        : null

      const namesToLookup = new Set<string>([
        ...excludedEntityTypes,
        ...blockedEntityTypes,
        ...globalEntityTypes,
        ...(requestedEntityTypes ?? []),
        ...validatedParentArms.map((entry) => entry.parentEntityId),
      ])
      const entityTypeIds = namesToLookup.size > 0
        ? await deps.lookupEntityTypeIds(db, namesToLookup)
        : new Map<string, number>()

      const arms: RawBuilder<unknown>[] = []
      let maxWordSlots = tokens.length

      const requestedTenantTypes = requestedEntityTypes?.filter(
        (entityType) => !blockedSet.has(entityType) && !globalTypes.has(entityType),
      )
      const requestedTenantTypeIds = requestedTenantTypes
        ? requestedTenantTypes
            .map((entityType) => entityTypeIds.get(entityType))
            .filter((id): id is number => id !== undefined)
        : null
      const activeParentArms = validatedParentArms
        .map((entry) => ({
          ...entry,
          parentTypeId: entityTypeIds.get(entry.parentEntityId),
        }))
        .filter((entry): entry is typeof entry & { parentTypeId: number } => entry.parentTypeId !== undefined)

      const needsTenantDirectArm = requestedTenantTypeIds === null || requestedTenantTypeIds.length > 0
      const needsTenantKeys = needsTenantDirectArm || activeParentArms.length > 0

      if (needsTenantKeys) {
        const tenantReadKeys = await host.resolveReadKeys({ tenantId }, keyDeps)
        const { allHashes: tenantAllHashes, hashesByWord: tenantHashesByWord } = host.hashSearchTokenCandidates(
          tokens,
          tenantReadKeys,
        )
        if (tenantAllHashes.length > 0) {
          maxWordSlots = Math.max(maxWordSlots, tenantHashesByWord.length)
          const tenantWordSlot = buildWordSlotExpr(sql.ref('st.token_hash'), tenantHashesByWord)

          // Arm 1: Tenant direct tokens
          if (needsTenantDirectArm) {
            const directPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${tenantId}`,
              sql<boolean>`st.token_hash = any(${sql.val(tenantAllHashes)}::bigint[])`,
            ]
            if (organizationIds) {
              directPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
            }
            if (compactFieldPredicate) {
              directPredicates.push(compactFieldPredicate)
            }
            if (requestedTenantTypeIds !== null) {
              directPredicates.push(sql<boolean>`st.entity_type = any(${sql.val(requestedTenantTypeIds)}::smallint[])`)
            } else {
              const disallowedIds = Array.from(new Set([
                ...excludedEntityTypes,
                ...blockedEntityTypes,
              ]))
                .map((entityType) => entityTypeIds.get(entityType))
                .filter((id): id is number => id !== undefined)
              if (disallowedIds.length > 0) {
                directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(disallowedIds)}::smallint[]))`)
              }
            }
            arms.push(sql`
              select
                et.name as entity_type,
                st.entity_id as entity_id,
                st.organization_id as organization_id,
                st.tenant_id as tenant_id,
                ${tenantWordSlot} as word_slot
              from search_tokens as st
              inner join search_token_entity_types as et on et.id = st.entity_type
              where ${sql.join(directPredicates, sql` and `)}
            `)
          }

          // Arm 2: Tenant declarative tokenParentSource arms
          for (const arm of activeParentArms) {
            const parentPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${tenantId}`,
              sql<boolean>`st.entity_type = ${arm.parentTypeId}::smallint`,
              sql<boolean>`st.token_hash = any(${sql.val(tenantAllHashes)}::bigint[])`,
              sql<boolean>`p.tenant_id = ${tenantId}`,
              sql<boolean>`st.organization_id is not distinct from p.organization_id`,
            ]
            if (organizationIds) {
              parentPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
              parentPredicates.push(sql<boolean>`p.organization_id = any(${sql.val(Array.from(organizationIds))}::uuid[])`)
            }
            if (compactFieldPredicate) {
              parentPredicates.push(compactFieldPredicate)
            }
            arms.push(sql`
              select
                ${arm.profileEntityId}::text as entity_type,
                ${sql.ref(`p.${arm.profileIdColumn}`)} as entity_id,
                p.organization_id as organization_id,
                p.tenant_id as tenant_id,
                ${tenantWordSlot} as word_slot
              from search_tokens as st
              inner join ${sql.table(arm.joinTable)} as p
                on ${sql.ref(`p.${arm.parentIdColumn}`)} = st.entity_id
              where ${sql.join(parentPredicates, sql` and `)}
            `)
          }
        }
      }

      // Arm 3: Platform-wide global catalogue tokens (`tenant_id IS NULL`, instance HKDF key)
      const globalTypeIds = globalEntityTypes
        .filter((entityType) => !blockedSet.has(entityType))
        .map((entityType) => entityTypeIds.get(entityType))
        .filter((id): id is number => id !== undefined)
      if (globalTypeIds.length > 0) {
        const instanceReadKeys = await host.resolveReadKeys({ tenantId: null }, keyDeps)
        const { allHashes: instanceAllHashes, hashesByWord: instanceHashesByWord } = host.hashSearchTokenCandidates(
          tokens,
          instanceReadKeys,
        )
        if (instanceAllHashes.length > 0) {
          maxWordSlots = Math.max(maxWordSlots, instanceHashesByWord.length)
          const instanceWordSlot = buildWordSlotExpr(sql.ref('st.token_hash'), instanceHashesByWord)
          const globalPredicates: RawBuilder<boolean>[] = [
            sql<boolean>`st.tenant_id is null`,
            sql<boolean>`st.token_hash = any(${sql.val(instanceAllHashes)}::bigint[])`,
            sql<boolean>`st.entity_type = any(${sql.val(globalTypeIds)}::smallint[])`,
          ]
          if (organizationIds) {
            globalPredicates.push(sql<boolean>`st.organization_id is null`)
          }
          if (compactFieldPredicate) {
            globalPredicates.push(compactFieldPredicate)
          }
          arms.push(sql`
            select
              et.name as entity_type,
              st.entity_id as entity_id,
              st.organization_id as organization_id,
              st.tenant_id as tenant_id,
              ${instanceWordSlot} as word_slot
            from search_tokens as st
            inner join search_token_entity_types as et on et.id = st.entity_type
            where ${sql.join(globalPredicates, sql` and `)}
          `)
        }
      }

      if (arms.length === 0) return []

      const unionSql = sql.join(arms, sql` union all `)
      const compactProjection: SearchTokenLogicalProjection = {
        entityTypeRef: 'combined.entity_type',
        recordIdRef: 'combined.entity_id',
        organizationIdRef: 'combined.organization_id',
        tenantIdRef: 'combined.tenant_id',
        recordIdIsUuid: true,
      }
      const outerPredicates: RawBuilder<boolean>[] = [
        buildEligibilityPredicate(compactProjection),
      ]
      if (blockedEntityTypes.length > 0) {
        outerPredicates.push(
          sql<boolean>`not (combined.entity_type = any(${sql.val(Array.from(blockedEntityTypes))}::text[]))`,
        )
      }
      if (!requestedEntityTypes?.length && excludedEntityTypes.length > 0) {
        outerPredicates.push(
          sql<boolean>`not (combined.entity_type = any(${sql.val(Array.from(excludedEntityTypes))}::text[]))`,
        )
      }
      if (buildIndexDocPredicate) {
        outerPredicates.push(buildIndexDocPredicate(compactProjection))
      }
      if (buildAccessPredicate) {
        outerPredicates.push(buildAccessPredicate(compactProjection))
      }

      if (singleToken) {
        return await selectSingleTokenMatches(db, {
          arms,
          predicates: outerPredicates,
          limit,
          offset,
        })
      }

      const matchCountExpr = buildCompactMatchCountExpr(maxWordSlots)
      const offsetClause = offset !== undefined ? sql` offset ${offset}` : sql``
      const result = await sql<TokenMatchRow>`
        select
          combined.entity_type as entity_type,
          combined.entity_id::text as entity_id,
          combined.organization_id as organization_id,
          ${matchCountExpr} as match_count
        from (${unionSql}) as combined
        where ${sql.join(outerPredicates, sql` and `)}
        group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
        order by ${matchCountExpr} desc, combined.entity_type, combined.entity_id, combined.organization_id
        limit ${limit}${offsetClause}
      `.execute(db)

      return result.rows
    })

    return rows.map((row) => ({
      entityType: row.entity_type,
      recordId: row.entity_id,
      organizationId: row.organization_id ?? null,
      matchCount:
        typeof row.match_count === 'string'
          ? parseInt(row.match_count, 10)
          : typeof row.match_count === 'bigint'
            ? Number(row.match_count)
            : row.match_count,
    }))
  }

  const purgeEntity = async (
    db: SearchTokenDbExecutor,
    input: LogicalEntityPurgeInput,
  ): Promise<void> => {
    const executor = input.trx ?? db
    const inCallerTx = Boolean(input.trx) || isTransactionalExecutor(executor)
    const normalizedOrganizationId =
      typeof input.organizationId === 'string' && input.organizationId.trim().length > 0
        ? input.organizationId.trim()
        : null

    const deleteFromTable = async (
      targetExecutor: SearchTokenDbExecutor,
      tableName: 'search_tokens' | 'search_tokens_v2',
      entityTypeValue: string | number,
      entityIds?: readonly string[],
    ): Promise<void> => {
      let query = (targetExecutor as any).deleteFrom(tableName)
      query = typeof entityTypeValue === 'number'
        ? query.where(sql<boolean>`entity_type = ${entityTypeValue}::smallint`)
        : query.where('entity_type', '=', entityTypeValue)
      query = query.where('tenant_id', '=', input.tenantId)
      if (normalizedOrganizationId !== null) {
        query = query.where('organization_id', '=', normalizedOrganizationId)
      }
      if (entityIds?.length) {
        query = query.where('entity_id', 'in', Array.from(entityIds))
      }
      await query.execute()
    }

    const purgeCompactTableLocked = async (
      tableName: 'search_tokens' | 'search_tokens_v2',
      entityTypeId: number,
    ): Promise<void> => {
      let cursorId: string | null = null
      while (true) {
        let idQuery = (executor as any)
          .selectFrom(tableName)
          .select('entity_id')
          .distinct()
          .where(sql<boolean>`entity_type = ${entityTypeId}::smallint`)
          .where('tenant_id', '=', input.tenantId)
        if (normalizedOrganizationId !== null) {
          idQuery = idQuery.where('organization_id', '=', normalizedOrganizationId)
        }
        if (cursorId !== null) {
          idQuery = idQuery.where('entity_id', '>', cursorId)
        }
        const idRows = await idQuery
          .orderBy('entity_id', 'asc')
          .limit(COMPACT_PURGE_LOCK_BATCH_SIZE)
          .execute() as Array<{ entity_id: string }>
        if (!idRows.length) break

        cursorId = normalizeSearchTokenUuid(String(idRows[idRows.length - 1]!.entity_id))
        const candidateIds = idRows
          .map((row) => String(row.entity_id))
          .filter((id) => isSearchTokenUuid(id))
          .map((id) => normalizeSearchTokenUuid(id))

        if (candidateIds.length > 0) {
          const deleteLockedBatch = async (trx: SearchTokenDbExecutor): Promise<void> => {
            await acquireShadowLocks(trx, input.entityType, candidateIds)
            await deleteFromTable(trx, tableName, entityTypeId, candidateIds)
          }
          if (inCallerTx) {
            await deleteLockedBatch(executor)
          } else {
            await runReadCommittedTransaction(executor, deleteLockedBatch)
          }
        }

        if (idRows.length < COMPACT_PURGE_LOCK_BATCH_SIZE) break
      }
    }

    await deps.withStorageModeRetry(executor as unknown as SearchTokenProbeExecutor, async (mode) => {
      if (mode === 'compact_v2') {
        const entityTypeId = await deps.lookupEntityTypeId(executor, input.entityType, {
          bypassNegativeCache: true,
          inCallerTx,
        })
        if (entityTypeId === null) return
        await purgeCompactTableLocked('search_tokens', entityTypeId)
        return
      }

      await deleteFromTable(executor, 'search_tokens', input.entityType)
      if (mode === 'legacy_v1_with_shadow') {
        const entityTypeId = await deps.lookupEntityTypeId(executor, input.entityType, {
          bypassNegativeCache: true,
          inCallerTx,
        })
        if (entityTypeId !== null) {
          await purgeCompactTableLocked('search_tokens_v2', entityTypeId)
        }
      }
    }, { inCallerTx })
  }

  return {
    searchRankedCandidates,
    purgeEntity,
  }
}
