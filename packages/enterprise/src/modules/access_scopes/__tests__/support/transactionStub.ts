/** Transaction members a fake `EntityManager` needs for `withAtomicFlush` and advisory locks. */
export function transactionStub() {
  let active = false
  return {
    isInTransaction: () => active,
    begin: jest.fn(async () => { active = true }),
    commit: jest.fn(async () => { active = false }),
    rollback: jest.fn(async () => { active = false }),
    execute: jest.fn(async (_sql: string, _params?: readonly unknown[]) => [] as unknown[]),
  }
}
