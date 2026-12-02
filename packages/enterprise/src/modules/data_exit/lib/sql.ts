import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { SqlExecutor } from './tableJsonExporter'

export function createEmSqlExecutor(em: EntityManager): SqlExecutor {
  return async (sql, params, options) =>
    em.fork().transactional(
      async (tem) => {
        const connection = tem.getConnection()
        const ctx = tem.getTransactionContext()
        const timeout = options?.statementTimeoutMs
        if (timeout && Number.isInteger(timeout) && timeout > 0) {
          await connection.execute(`set local statement_timeout = ${timeout}`, [], 'run', ctx)
        }
        return (await connection.execute(sql, params, 'all', ctx)) as Record<string, unknown>[]
      },
      { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true },
    )
}
