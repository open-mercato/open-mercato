/**
 * Work Inbox — the read session the bounded coordinator selects pages through
 * (#8165). The coordinator never builds SQL itself; it asks this seam to run a
 * snapshot, isolate one source's work, count a source's candidate keys and
 * select one globally ordered page of keys across sources.
 *
 * `sqlWorkInboxReadSession` is the production implementation (PostgreSQL through
 * the MikroORM query builder). It is also registered in DI as
 * `workInboxReadSession`, which is how tests substitute an in-memory one.
 */

import {
  IsolationLevel,
  TransactionPropagation,
  raw,
  type EntityManager,
} from '@mikro-orm/core'
import type { WorkInboxKeyRelation } from './provider'

export type WorkInboxKeySource = {
  moduleId: string
  kind: string
  relation: WorkInboxKeyRelation
}

export type WorkInboxKeyCount = {
  total: number
  distinctIds: number
}

export type WorkInboxSelectedKey = {
  moduleId: string
  kind: string
  id: string
}

export type WorkInboxReadSession = {
  /** One coherent, read-only snapshot for every query of a request. */
  run: <T>(em: EntityManager, work: (em: EntityManager) => Promise<T>) => Promise<T>
  /** A failure inside `work` rolls back only `work` (a savepoint). */
  isolate: <T>(em: EntityManager, work: (em: EntityManager) => Promise<T>) => Promise<T>
  /** Aggregates only: no candidate row ever leaves the database. */
  countKeys: (em: EntityManager, source: WorkInboxKeySource) => Promise<WorkInboxKeyCount>
  /** At most `window.limit` keys, in canonical order, after `window.offset`. */
  selectKeyPage: (
    em: EntityManager,
    sources: readonly WorkInboxKeySource[],
    window: { limit: number; offset: number },
  ) => Promise<WorkInboxSelectedKey[]>
}

const KEY_ALIAS = 'wi'

type QueryBuilderLike = {
  select: (fields: unknown) => QueryBuilderLike
  where: (where: unknown) => QueryBuilderLike
  unionAll: (...others: QueryBuilderLike[]) => QueryBuilderLike
  orderBy: (orderBy: unknown) => QueryBuilderLike
  limit: (limit: number) => QueryBuilderLike
  offset: (offset: number) => QueryBuilderLike
  execute: (mode: 'all' | 'get', mapResults?: boolean) => Promise<unknown>
}

type QueryBuilderEntityManager = EntityManager & {
  createQueryBuilder: (entity: unknown, alias?: string) => QueryBuilderLike
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function columnReference(em: EntityManager, relation: WorkInboxKeyRelation, property: string): string {
  const meta = em.getMetadata().get(relation.entity as never)
  const prop = meta.properties[property as never] as { fieldNames?: string[] } | undefined
  const fieldName = prop?.fieldNames?.[0]
  if (!fieldName) {
    throw new Error(`[internal] work inbox key column "${property}" is not mapped on ${meta.className}`)
  }
  return `${quoteIdentifier(KEY_ALIAS)}.${quoteIdentifier(fieldName)}`
}

/**
 * Canonical key expressions (#8165 Q4). Priority mirrors
 * `normalizeWorkInboxPriority` + `workInboxPriorityRank`: case-insensitive, an
 * unknown or absent label ranks as `medium`. Timestamps are truncated to the
 * millisecond precision the wire format carries.
 */
function buildKeyQuery(em: EntityManager, source: WorkInboxKeySource): QueryBuilderLike {
  const { relation } = source
  const id = columnReference(em, relation, relation.columns.id)
  const priority = relation.columns.priority
    ? `case lower(${columnReference(em, relation, relation.columns.priority)}) when 'extreme' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 2 end`
    : '2'
  const dueAt = relation.columns.dueAt
    ? `date_trunc('milliseconds', ${columnReference(em, relation, relation.columns.dueAt)})::timestamptz`
    : 'null::timestamptz'
  const createdAt = `date_trunc('milliseconds', ${columnReference(em, relation, relation.columns.createdAt)})::timestamptz`
  return (em as QueryBuilderEntityManager)
    .createQueryBuilder(relation.entity, KEY_ALIAS)
    .select([
      raw(`cast(? as text) as module_id`, [source.moduleId]),
      raw(`cast(? as text) as kind`, [source.kind]),
      raw(`${id}::text as id`),
      raw(`(${priority})::int as priority_rank`),
      raw(`${dueAt} as due_at`),
      raw(`${createdAt} as created_at`),
    ])
    .where(relation.where)
}

const KEY_ORDER = [
  { [raw('k.priority_rank')]: 'asc' },
  { [raw('k.due_at')]: 'asc nulls last' },
  { [raw('k.created_at')]: 'asc nulls last' },
  { [raw('k.id collate "C"')]: 'asc' },
  { [raw('k.module_id collate "C"')]: 'asc' },
  { [raw('k.kind collate "C"')]: 'asc' },
]

function toSafeCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : Number(value ?? 0)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('[internal] work inbox candidate count is outside the safe integer range')
  }
  return parsed
}

export class WorkInboxReadSessionError extends Error {}

export const sqlWorkInboxReadSession: WorkInboxReadSession = {
  async run(em, work) {
    if (em.isInTransaction()) return work(em)
    return em.transactional((snapshot) => work(snapshot), {
      isolationLevel: IsolationLevel.REPEATABLE_READ,
      readOnly: true,
    })
  },

  async isolate(em, work) {
    let sourceFailure: { error: unknown } | undefined
    try {
      return await em.transactional(async (nested) => {
        try {
          return await work(nested)
        } catch (error) {
          sourceFailure = { error }
          throw error
        }
      }, { propagation: TransactionPropagation.NESTED })
    } catch (error) {
      // A failure creating, releasing or rolling back the savepoint belongs to
      // the shared snapshot. Only the original source failure can be isolated.
      if (!sourceFailure || sourceFailure.error !== error) {
        throw new WorkInboxReadSessionError('Work Inbox read transaction failed', { cause: error })
      }
      // MikroORM preserves the callback error even when rollback fails. Check
      // the parent transaction itself before treating this as a local failure.
      try {
        await em.getConnection().execute('select 1', [], 'get', em.getTransactionContext())
      } catch (cause) {
        throw new WorkInboxReadSessionError('Work Inbox read transaction failed', { cause })
      }
      throw error
    }
  },

  async countKeys(em, source) {
    const row = (await (em as QueryBuilderEntityManager)
      .createQueryBuilder(buildKeyQuery(em, source), 'k')
      .select([
        raw('count(*) as total'),
        raw('count(distinct k.id) as distinct_ids'),
        raw('max(k.priority_rank) as max_priority_rank'),
        raw('max(k.due_at) as max_due_at'),
        raw('max(k.created_at) as max_created_at'),
      ])
      .execute('get', false)) as Record<string, unknown> | undefined
    return {
      total: toSafeCount(row?.total),
      distinctIds: toSafeCount(row?.distinct_ids),
    }
  },

  async selectKeyPage(em, sources, window) {
    if (sources.length === 0 || window.limit <= 0) return []
    const [first, ...rest] = sources.map((source) => buildKeyQuery(em, source))
    const union = rest.length > 0 ? first.unionAll(...rest) : first
    const rows = (await (em as QueryBuilderEntityManager)
      .createQueryBuilder(union, 'k')
      .select([raw('k.module_id'), raw('k.kind'), raw('k.id')])
      .orderBy(KEY_ORDER)
      .limit(window.limit)
      .offset(window.offset)
      .execute('all', false)) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      moduleId: String(row.module_id),
      kind: String(row.kind),
      id: String(row.id),
    }))
  },
}
