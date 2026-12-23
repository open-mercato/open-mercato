export type OrderHoldLockJournal = string[]

export const ORDER_HOLD_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

export function forkWithLockTransaction(journal?: OrderHoldLockJournal) {
  return {
    begin: jest.fn(async () => {
      journal?.push('begin')
    }),
    execute: jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql === ORDER_HOLD_LOCK_SQL) journal?.push(`lock:${String(params?.[0])}`)
      return []
    }),
    commit: jest.fn(async () => {
      journal?.push('commit')
    }),
    rollback: jest.fn(async () => {
      journal?.push('rollback')
    }),
  }
}
