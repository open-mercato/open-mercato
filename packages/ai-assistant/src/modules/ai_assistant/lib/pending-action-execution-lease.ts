import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('ai_assistant')

export interface PendingActionExecutionLeaseScope {
  tenantId: string
  pendingActionId: string
}

const activeInProcessExecutions = new Map<string, number>()

export class AiPendingActionExecutionActiveError extends Error {
  readonly code = 'execution_still_active' as const

  constructor(public readonly pendingActionId: string) {
    super(`Pending action "${pendingActionId}" is still actively executing.`)
    this.name = 'AiPendingActionExecutionActiveError'
  }
}

export function buildPendingActionExecutionLockKey(scope: PendingActionExecutionLeaseScope): string {
  return `ai_assistant:pending_action:exec:${scope.tenantId}:${scope.pendingActionId}`
}

export function isPendingActionExecutionActiveInProcess(scope: PendingActionExecutionLeaseScope): boolean {
  const key = buildPendingActionExecutionLockKey(scope)
  return (activeInProcessExecutions.get(key) ?? 0) > 0
}

export async function runWithInProcessPendingActionExecutionLease<T>(
  scope: PendingActionExecutionLeaseScope,
  fn: () => Promise<T>,
): Promise<T> {
  const key = buildPendingActionExecutionLockKey(scope)
  const current = activeInProcessExecutions.get(key) ?? 0
  if (current > 0) {
    throw new AiPendingActionExecutionActiveError(scope.pendingActionId)
  }
  activeInProcessExecutions.set(key, 1)
  try {
    return await fn()
  } finally {
    const next = (activeInProcessExecutions.get(key) ?? 1) - 1
    if (next <= 0) {
      activeInProcessExecutions.delete(key)
    } else {
      activeInProcessExecutions.set(key, next)
    }
  }
}

interface KyselyConnectionExecutor {
  connection(): {
    execute<T>(callback: (connection: unknown) => Promise<T>): Promise<T>
  }
}

interface SqlConnectionLike {
  execute<T = unknown>(
    query: string,
    params?: unknown[],
    method?: 'all' | 'get' | 'run',
    ctx?: unknown,
  ): Promise<T>
  getClient?: () => unknown
}

function getSqlConnection(em: EntityManager | null | undefined): SqlConnectionLike | null {
  if (!em || typeof em !== 'object') return null
  const candidate = em as { getConnection?: () => unknown }
  if (typeof candidate.getConnection !== 'function') return null
  const conn = candidate.getConnection()
  if (!conn || typeof conn !== 'object') return null
  const sqlConn = conn as SqlConnectionLike
  if (typeof sqlConn.execute !== 'function') return null
  return sqlConn
}

function getKyselyConnectionExecutor(conn: SqlConnectionLike): KyselyConnectionExecutor | null {
  if (typeof conn.getClient !== 'function') return null
  const client = conn.getClient()
  if (!client || typeof client !== 'object') return null
  const candidate = client as Partial<KyselyConnectionExecutor>
  if (typeof candidate.connection !== 'function') return null
  const builder = candidate.connection()
  if (!builder || typeof builder !== 'object' || typeof builder.execute !== 'function') return null
  return candidate as KyselyConnectionExecutor
}

function parseLockedFlag(result: unknown): boolean {
  if (!Array.isArray(result) || result.length === 0) return false
  const row = result[0]
  if (!row || typeof row !== 'object') return false
  const value = (row as Record<string, unknown>).locked
  return value === true || value === 't' || value === 1
}

function parseIdleTimeout(result: unknown): string | null {
  if (!Array.isArray(result) || result.length === 0) return null
  const row = result[0]
  if (!row || typeof row !== 'object') return null
  const value = (row as Record<string, unknown>).timeout
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Holds both an in-process execution guard and a dedicated PostgreSQL
 * session-level advisory lock for the entire duration of `fn()`.
 *
 * When a worker process dies mid-execution, PostgreSQL closes the backend
 * session and releases the session advisory lock automatically. While the
 * worker is still alive, any concurrent reconciliation probe sees the lock
 * held and refuses to mark the action `not_applied` or release its
 * idempotency key.
 */
export async function withPendingActionExecutionLease<T>(
  em: EntityManager | null | undefined,
  scope: PendingActionExecutionLeaseScope,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithInProcessPendingActionExecutionLease(scope, async () => {
    const conn = getSqlConnection(em)
    const kysely = conn ? getKyselyConnectionExecutor(conn) : null
    if (!conn || !kysely) {
      return fn()
    }

    const lockKey = buildPendingActionExecutionLockKey(scope)
    return kysely.connection().execute(async (sessionConn) => {
      const acquireResult = await conn.execute(
        'select pg_try_advisory_lock(hashtextextended(?::text, 0)) as locked',
        [lockKey],
        'all',
        sessionConn,
      )
      if (!parseLockedFlag(acquireResult)) {
        throw new AiPendingActionExecutionActiveError(scope.pendingActionId)
      }

      let previousIdleTimeout: string | null = null
      try {
        const timeoutResult = await conn.execute(
          "select current_setting('idle_session_timeout', true) as timeout",
          [],
          'all',
          sessionConn,
        )
        previousIdleTimeout = parseIdleTimeout(timeoutResult)
        if (previousIdleTimeout !== null && previousIdleTimeout !== '0') {
          await conn.execute(
            "select set_config('idle_session_timeout', '0', false)",
            [],
            'all',
            sessionConn,
          )
        }
      } catch (error) {
        logger.warn('Failed to disable idle_session_timeout on pending action lease connection', {
          pendingActionId: scope.pendingActionId,
          err: error,
        })
        reportTelemetryError(error, {
          module: 'ai_assistant',
          code: 'ai_assistant.pending_action_lease_timeout_config_failed',
        })
      }

      try {
        return await fn()
      } finally {
        try {
          await conn.execute(
            'select pg_advisory_unlock(hashtextextended(?::text, 0)) as unlocked',
            [lockKey],
            'all',
            sessionConn,
          )
        } catch (error) {
          logger.warn('Failed to unlock pending action execution lease', {
            pendingActionId: scope.pendingActionId,
            err: error,
          })
          reportTelemetryError(error, {
            module: 'ai_assistant',
            code: 'ai_assistant.pending_action_lease_unlock_failed',
          })
        }
        if (previousIdleTimeout !== null && previousIdleTimeout !== '0') {
          try {
            await conn.execute(
              "select set_config('idle_session_timeout', ?::text, false)",
              [previousIdleTimeout],
              'all',
              sessionConn,
            )
          } catch (error) {
            logger.warn('Failed to restore idle_session_timeout on pending action lease connection', {
              pendingActionId: scope.pendingActionId,
              err: error,
            })
            reportTelemetryError(error, {
              module: 'ai_assistant',
              code: 'ai_assistant.pending_action_lease_timeout_restore_failed',
            })
          }
        }
      }
    })
  })
}

/**
 * Probes and transactionally fences the execution lease inside an active
 * `em.transactional` boundary.
 *
 * Returns `true` only when no live execution holds the lease (in-process or
 * in PostgreSQL), and holds `pg_try_advisory_xact_lock` until the surrounding
 * transaction commits or rolls back so no concurrent executor can start while
 * reconciliation is committing.
 */
export async function tryFencePendingActionExecutionInTransaction(
  tx: EntityManager,
  scope: PendingActionExecutionLeaseScope,
): Promise<boolean> {
  if (isPendingActionExecutionActiveInProcess(scope)) {
    return false
  }
  const lockKey = buildPendingActionExecutionLockKey(scope)
  const txCandidate = tx as { execute?: (query: string, params?: unknown[]) => Promise<unknown> }
  if (typeof txCandidate.execute === 'function') {
    const result = await txCandidate.execute(
      'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
      [lockKey],
    )
    return parseLockedFlag(result)
  }
  const conn = getSqlConnection(tx)
  if (!conn) return true
  const txContext =
    typeof (tx as { getTransactionContext?: () => unknown }).getTransactionContext === 'function'
      ? (tx as { getTransactionContext: () => unknown }).getTransactionContext()
      : undefined
  const result = await conn.execute(
    'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
    [lockKey],
    'all',
    txContext,
  )
  return parseLockedFlag(result)
}

/**
 * Read-only check reporting whether a live worker currently holds the
 * execution lease for `scope` (either in this process or in another process
 * connected to PostgreSQL).
 */
export async function isPendingActionExecutionActive(
  em: EntityManager | null | undefined,
  scope: PendingActionExecutionLeaseScope,
): Promise<boolean> {
  if (isPendingActionExecutionActiveInProcess(scope)) {
    return true
  }
  if (!em || typeof em.transactional !== 'function' || !getSqlConnection(em)) {
    return false
  }
  return em.transactional(async (tx) => {
    const fenced = await tryFencePendingActionExecutionInTransaction(
      tx as unknown as EntityManager,
      scope,
    )
    return !fenced
  })
}
