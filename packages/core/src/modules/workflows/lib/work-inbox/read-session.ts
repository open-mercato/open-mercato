/**
 * Work Inbox — PostgreSQL read session for bounded key-projection pagination (#8165).
 *
 * The coordinator delegates snapshot management, per-source savepoint isolation,
 * aggregate key counting/validation, and globally ordered `UNION ALL` key-page
 * selection to this seam. Registered in DI as `workInboxReadSession` so unit
 * tests can substitute an in-memory session while production and PostgreSQL
 * integration tests execute real SQL through MikroORM's query builder.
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
  /** One coherent, read-only repeatable-read snapshot for every query of a request. */
  run: <T>(em: EntityManager, work: (em: EntityManager) => Promise<T>) => Promise<T>
  /** A failure inside `work` rolls back only `work` (PostgreSQL SAVEPOINT). */
  isolate: <T>(em: EntityManager, work: (em: EntityManager) => Promise<T>) => Promise<T>
  /** Aggregates only: forces sort-expression evaluation and validates unique ids. */
  countKeys: (em: EntityManager, source: WorkInboxKeySource) => Promise<WorkInboxKeyCount>
  /** At most `window.limit` keys in canonical global order after `window.offset`. */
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
  const props = meta.properties as Record<string, { fieldNames?: string[] } | undefined>
  const prop = Object.prototype.hasOwnProperty.call(props, property) ? props[property] : undefined
  const fieldName = prop?.fieldNames?.[0]
  if (!fieldName) {
    throw new Error(`[internal] work inbox key column "${property}" is not mapped on ${meta.className}`)
  }
  return `${quoteIdentifier(KEY_ALIAS)}.${quoteIdentifier(fieldName)}`
}

/**
 * Canonical key projection (#8165 Q4):
 * - trusted `module_id` and `kind` bound as parameters by the coordinator;
 * - case-insensitive priority ordinal (`extreme=0, high=1, medium/unset/unknown=2, low=3`);
 * - millisecond-truncated timestamps matching JS `Date.prototype.toISOString()`.
 */
function buildKeyQuery(em: EntityManager, source: WorkInboxKeySource): QueryBuilderLike {
  const { relation } = source
  const id = columnReference(em, relation, relation.columns.id)
  const priority = relation.columns.priority
    ? `case lower(${columnReference(em, relation, relation.columns.priority)}::text) when 'extreme' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 2 end`
    : '2'
  const dueAt = relation.columns.dueAt
    ? `date_trunc('milliseconds', ${columnReference(em, relation, relation.columns.dueAt)})::timestamptz`
    : 'null::timestamptz'
  const createdAt = `date_trunc('milliseconds', ${columnReference(em, relation, relation.columns.createdAt)})::timestamptz`

  return (em as QueryBuilderEntityManager)
    .createQueryBuilder(relation.entity, KEY_ALIAS)
    .select([
      raw('cast(? as text) as module_id', [source.moduleId]),
      raw('cast(? as text) as kind', [source.kind]),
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
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'bigint'
        ? Number(value)
        : Number(value ?? 0)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('[internal] work inbox candidate count is outside the safe integer range')
  }
  return parsed
}

export const sqlWorkInboxReadSession: WorkInboxReadSession = {
  async run(em, work) {
    if (em.isInTransaction()) return work(em)
    return em.transactional((snapshot) => work(snapshot), {
      isolationLevel: IsolationLevel.REPEATABLE_READ,
      readOnly: true,
    })
  },

  async isolate(em, work) {
    return em.transactional((nested) => work(nested), {
      propagation: TransactionPropagation.NESTED,
    })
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
