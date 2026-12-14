import type { EntityManager } from '@mikro-orm/postgresql'
import { AdvisoryLockUnavailableError, withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'

/**
 * Runs `run` with a scope-wide lock held. Both call sites read state, talk to Tillio and then
 * write, and neither store underneath them offers a compare-and-set, so re-checking before the
 * write can only narrow the race, never close it.
 *
<<<<<<< HEAD
 * `pg_advisory_xact_lock` is the same primitive `attachments`, `notifications` and `sso` use, and
 * it releases with the transaction, so a request that dies mid-section cannot leave it held. The
 * transaction exists to own the lock: the work inside writes through its own services and is not
 * made atomic by it.
=======
 * The lock is the shared transaction advisory lock, so a request that dies mid-section cannot
 * leave it held, and a contender waits between attempts without holding a connection. The
 * transaction exists to own the lock: `run` writes through services that use their own pooled
 * connection, so each holder needs two connections. Operator and pull locks share one
 * per-process holder cap of half the pool, which keeps a connection free for every admitted
 * holder's work instead of letting lock transactions take the whole pool (#8129).
>>>>>>> d1b6059eae (fix(tillio): reserve pool capacity for locked operations (#8129) (#11003))
 */
export type TillioLockRunner = <T>(run: () => Promise<T>) => Promise<T>

function maxConcurrentHolders(em: EntityManager): number {
  const poolMax = em.config.get('pool')?.max ?? 2
  return Math.max(1, Math.floor(poolMax / 2))
}

export function createTillioLock(em: EntityManager, key: string): TillioLockRunner {
<<<<<<< HEAD
  return async <T>(run: () => Promise<T>): Promise<T> =>
    em.transactional(async (tx) => {
      await tx.getConnection().execute('select pg_advisory_xact_lock(hashtext(?::text))', [key])
      return run()
    })
=======
  return async <T>(run: () => Promise<T>): Promise<T> => {
    const deadlineAt = Date.now() + 15_000
    while (true) {
      const remainingMs = deadlineAt - Date.now()
      if (remainingMs <= 0) throw new AdvisoryLockUnavailableError('deadline', key)
      const attempt = await withAdvisoryXactLock(em, key, async (txEm) => {
        const rows = await txEm.execute<Array<{ locked: boolean }>>(
          'select pg_try_advisory_xact_lock(hashtext(?::text)) as locked',
          [key],
        )
        if (rows[0]?.locked !== true) return { acquired: false as const }
        return { acquired: true as const, value: await run() }
      }, { maxConcurrentHolders: maxConcurrentHolders(em), waitDeadlineMs: remainingMs })
      if (attempt.acquired) return attempt.value
      const retryDelayMs = Math.min(50, Math.max(0, deadlineAt - Date.now()))
      await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs))
    }
  }
>>>>>>> d1b6059eae (fix(tillio): reserve pool capacity for locked operations (#8129) (#11003))
}

export function tillioOperatorLockKey(scope: IntegrationScope): string {
  return `tillio:operators:${scope.tenantId}:${scope.organizationId}`
}

export function tillioPullLockKey(scope: IntegrationScope): string {
  return `tillio:pull:${scope.tenantId}:${scope.organizationId}`
}
