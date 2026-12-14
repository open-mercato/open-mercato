import type { EntityManager } from '@mikro-orm/postgresql'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'

/**
 * Runs `run` with a scope-wide lock held. Both call sites read state, talk to Tillio and then
 * write, and neither store underneath them offers a compare-and-set, so re-checking before the
 * write can only narrow the race, never close it.
 *
 * The lock is the shared transaction advisory lock, so a request that dies mid-section cannot
 * leave it held, and a contender waits between attempts without holding a connection. The
 * transaction exists to own the lock: `run` writes through services that use their own pooled
 * connection, so each holder needs two connections. Operator and pull locks share one
 * per-process holder cap of half the pool, which keeps a connection free for every admitted
 * holder's work instead of letting lock transactions take the whole pool (#8129).
 */
export type TillioLockRunner = <T>(run: () => Promise<T>) => Promise<T>

function maxConcurrentHolders(em: EntityManager): number {
  const poolMax = em.config.get('pool')?.max ?? 2
  return Math.max(1, Math.floor(poolMax / 2))
}

export function createTillioLock(em: EntityManager, key: string): TillioLockRunner {
  return async <T>(run: () => Promise<T>): Promise<T> =>
    withAdvisoryXactLock(em, key, () => run(), { maxConcurrentHolders: maxConcurrentHolders(em) })
}

export function tillioOperatorLockKey(scope: IntegrationScope): string {
  return `tillio:operators:${scope.tenantId}:${scope.organizationId}`
}

export function tillioPullLockKey(scope: IntegrationScope): string {
  return `tillio:pull:${scope.tenantId}:${scope.organizationId}`
}
