import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { SqlExecutor } from './tableJsonExporter'

export function createEmSqlExecutor(em: EntityManager): SqlExecutor {
  return async (sql, params) =>
    em.fork().transactional(
      async (tem) =>
        (await tem.getConnection().execute(sql, params, 'all', tem.getTransactionContext())) as Record<string, unknown>[],
      { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true },
    )
}
