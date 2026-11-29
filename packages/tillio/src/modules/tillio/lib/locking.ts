import { setTimeout as delay } from 'node:timers/promises'
import type { EntityManager } from '@mikro-orm/postgresql'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'

/**
 * The successful transaction keeps the established scope lock through the provider request
 * and persistence. A failed try ends its transaction before waiting, so contenders leave
 * a connection for the credential store. Preserve hashtext so mixed versions serialize.
 */
export type TillioLockRunner = <T>(run: () => Promise<T>) => Promise<T>

const LOCK_WAIT_MS = 15_000
const TRY_LOCK_SQL = 'select pg_try_advisory_xact_lock(hashtext(?::text)) as locked'

export function createTillioLock(em: EntityManager, key: string): TillioLockRunner {
  return async <T>(run: () => Promise<T>): Promise<T> => {
    const lockEm = em.fork({ disableContextResolution: true, useContext: false, disableTransactions: false })
    const deadline = Date.now() + LOCK_WAIT_MS

    for (let attempt = 1; ; attempt += 1) {
      const result = await lockEm.transactional(async (tx) => {
        const [row] = await tx.execute<Array<{ locked: boolean }>>(TRY_LOCK_SQL, [key])
        if (row?.locked !== true) return { acquired: false } as const
        return { acquired: true, value: await run() } as const
      })
      if (result.acquired) return result.value

      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const backoff = calculateBackoffDelayMs(Math.min(attempt, 5), { baseDelayMs: 50, maxJitterMs: 25 })
      await delay(Math.min(backoff, remaining))
      if (Date.now() >= deadline) break
    }
    throw new Error('[internal] Tillio advisory lock wait deadline exceeded')
  }
}

export function tillioOperatorLockKey(scope: IntegrationScope): string {
  return `tillio:operators:${scope.tenantId}:${scope.organizationId}`
}

export function tillioPullLockKey(scope: IntegrationScope): string {
  return `tillio:pull:${scope.tenantId}:${scope.organizationId}`
}
