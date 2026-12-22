import { sql } from 'kysely'
import type { SearchTokenDbExecutor } from './types'

export const SEARCH_TOKEN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isSearchTokenUuid(value: unknown): value is string {
  return typeof value === 'string' && SEARCH_TOKEN_UUID_RE.test(value)
}

export function normalizeSearchTokenUuid(value: string): string {
  return value.trim().toLowerCase()
}

export function isTransactionalExecutor(db: unknown): boolean {
  return Boolean((db as { isTransaction?: boolean } | null | undefined)?.isTransaction)
}

export async function runReadCommittedTransaction<T>(
  db: SearchTokenDbExecutor,
  callback: (trx: SearchTokenDbExecutor) => Promise<T>,
  options?: { inCallerTx?: boolean },
): Promise<T> {
  if (options?.inCallerTx || isTransactionalExecutor(db)) {
    return await callback(db)
  }
  const builder = (db as { transaction: () => any }).transaction()
  const scoped = typeof builder.setIsolationLevel === 'function'
    ? builder.setIsolationLevel('read committed')
    : builder
  return await scoped.execute(callback)
}

export async function acquireShadowLock(
  trx: SearchTokenDbExecutor,
  entityType: string,
  entityId: string,
): Promise<void> {
  const lockKey = `om:st:${entityType}:${normalizeSearchTokenUuid(entityId)}`
  await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
}

export async function acquireShadowLocks(
  trx: SearchTokenDbExecutor,
  entityType: string,
  entityIds: Iterable<string>,
): Promise<void> {
  const lockKeys = Array.from(
    new Set(
      Array.from(entityIds, (id) => `om:st:${entityType}:${normalizeSearchTokenUuid(id)}`),
    ),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!lockKeys.length) return
  await sql`
    select pg_advisory_xact_lock(k)
    from (
      select distinct hashtextextended(lock_key, 0) as k
      from unnest(${sql.val(lockKeys)}::text[]) as lock_key
      order by 1 asc
    ) as locks
  `.execute(trx)
}

export async function acquireShadowLockKeys(
  trx: SearchTokenDbExecutor,
  lockKeys: Iterable<string>,
): Promise<void> {
  const uniqueKeys = Array.from(new Set(lockKeys)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!uniqueKeys.length) return
  await sql`
    select pg_advisory_xact_lock(k)
    from (
      select distinct hashtextextended(lock_key, 0) as k
      from unnest(${sql.val(uniqueKeys)}::text[]) as lock_key
      order by 1 asc
    ) as locks
  `.execute(trx)
}
