import { sql, type RawBuilder } from 'kysely'
import { compileRowAccessTermsSql } from '@open-mercato/shared/lib/access/terms'
import type { SearchAccessRestriction } from '@open-mercato/shared/modules/search'

/**
 * `SearchOptions.accessRestrictions` compiled to one predicate over a ranked row, so a strategy can
 * AND it into its ranking query next to the index-doc predicate, before `LIMIT/OFFSET`. Each
 * restricted entity type contributes `entity_type <> X OR exists (select 1 from <base table> …)`;
 * a denied type contributes `entity_type <> X`. Governed tables are expected to use UUID keys.
 */

export const SEARCH_ACCESS_ALIAS = 'om_search_access'

export type SearchAccessTarget = {
  /** Column of the ranked table holding the entity type (`module:entity`). */
  entityTypeRef: string
  /** Column of the ranked table holding the record id. */
  recordIdRef: string
  /** Whether `recordIdRef` is already typed `uuid`. */
  recordIdIsUuid?: boolean
}

function restrictionPredicate(restriction: SearchAccessRestriction, target: SearchAccessTarget): RawBuilder<boolean> {
  const entityType = sql.ref(target.entityTypeRef)
  if (restriction.kind === 'deny') {
    return sql<boolean>`${entityType} <> ${restriction.entityId}`
  }
  const recordId = target.recordIdIsUuid
    ? sql`${sql.ref(target.recordIdRef)}`
    : sql`(${sql.ref(target.recordIdRef)})::uuid`
  const allowed = compileRowAccessTermsSql(restriction.terms, { alias: SEARCH_ACCESS_ALIAS })
  return sql<boolean>`(case when ${entityType} = ${restriction.entityId} then exists (select 1 from ${sql.table(restriction.table)} as ${sql.id(SEARCH_ACCESS_ALIAS)} where ${sql.ref(`${SEARCH_ACCESS_ALIAS}.id`)} = ${recordId} and ${allowed}) else true end)`
}

export function buildSearchAccessPredicate(
  restrictions: readonly SearchAccessRestriction[] | undefined,
  target: SearchAccessTarget,
): RawBuilder<boolean> | null {
  if (!restrictions || restrictions.length === 0) return null
  const predicates = restrictions.map((restriction) => restrictionPredicate(restriction, target))
  if (predicates.length === 1) return predicates[0]
  return sql<boolean>`(${sql.join(predicates, sql` and `)})`
}
