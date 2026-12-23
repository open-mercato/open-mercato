import type { EntityManager } from '@mikro-orm/postgresql'
import { createTillioLock, tillioOperatorLockKey, tillioPullLockKey } from '../lib/locking'

type FakeTransaction = {
  execute: jest.Mock
  getConnection: jest.Mock
}

type Latch = { promise: Promise<void>; release: () => void }

const LOCK_SQL = 'select pg_try_advisory_xact_lock(hashtextextended(?, 0)) as locked'

function createLatch(): Latch {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function fakeEntityManager(order: string[], poolMax = 2): { em: EntityManager; tx: FakeTransaction; transactional: jest.Mock } {
  const tx: FakeTransaction = {
    execute: jest.fn(async () => {
      order.push('lock')
      return [{ locked: true }]
    }),
    getConnection: jest.fn(),
  }
  const transactional = jest.fn(async (callback: (transaction: FakeTransaction) => Promise<unknown>) => {
    order.push('begin')
    const result = await callback(tx)
    order.push('commit')
    return result
  })
  const em = {
    config: { get: (name: string) => (name === 'pool' ? { max: poolMax } : undefined) },
    fork: jest.fn(() => em),
    transactional,
  } as unknown as EntityManager
  return { em, tx, transactional }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

describe('createTillioLock', () => {
  it('takes the shared advisory lock on the transaction that wraps the critical section', async () => {
    const order: string[] = []
    const { em, tx } = fakeEntityManager(order)

    const result = await createTillioLock(em, 'tillio:pull:tn:org')(async () => {
      order.push('run')
      return 'done'
    })

    expect(result).toBe('done')
    expect(tx.execute).toHaveBeenCalledWith(LOCK_SQL, ['tillio:pull:tn:org'])
    expect(tx.getConnection).not.toHaveBeenCalled()
    expect(order).toEqual(['begin', 'lock', 'lock', 'run', 'commit'])
  })

  it('holds the legacy hash lock inside the shared lock before running the critical section', async () => {
    const { em, tx } = fakeEntityManager([])
    let legacyHeld = false
    tx.execute.mockImplementation(async (sql: string) => {
      if (sql === 'select pg_try_advisory_xact_lock(hashtext(?::text)) as locked') legacyHeld = true
      return [{ locked: true }]
    })

    await createTillioLock(em, 'tillio:operators:tn:org')(async () => {
      expect(legacyHeld).toBe(true)
    })
  })

  it('releases the transaction and holder slot before retrying a busy legacy key', async () => {
    const order: string[] = []
    const { em, tx, transactional } = fakeEntityManager(order)
    tx.execute
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([{ locked: false }])
    const run = jest.fn(async () => 'done')

    await expect(createTillioLock(em, 'tillio:operators:tn:org')(run)).resolves.toBe('done')
    expect(transactional).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(1)
    expect(order.indexOf('commit')).toBeLessThan(order.lastIndexOf('begin'))
  })

  it('bounds legacy-key contention without running the critical section', async () => {
    jest.useFakeTimers()
    try {
      const { em, tx } = fakeEntityManager([])
      tx.execute.mockImplementation(async (sql: string) => [{ locked: sql === LOCK_SQL }])
      const run = jest.fn(async () => 'done')
      const result = expect(createTillioLock(em, 'tillio:operators:tn:org')(run))
        .rejects.toMatchObject({ reason: 'deadline', key: 'tillio:operators:tn:org' })

      await jest.advanceTimersByTimeAsync(15_001)
      await result
      expect(run).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('propagates a failure from the critical section so the transaction rolls back and releases the lock', async () => {
    const order: string[] = []
    const { em } = fakeEntityManager(order)

    await expect(
      createTillioLock(em, 'tillio:operators:tn:org')(async () => {
        throw new Error('[internal] boom')
      }),
    ).rejects.toThrow('boom')
    expect(order).toEqual(['begin', 'lock', 'lock'])
  })

  it('shares half the pool across operator and pull locks and frees the slot after a failure', async () => {
    const { em: operatorEm } = fakeEntityManager([], 2)
    const { em: pullEm, transactional: pullTransactional } = fakeEntityManager([], 2)
    const operatorEntered = createLatch()
    const operatorRelease = createLatch()
    const failure = new Error('[internal] operator write failed')

    const operator = createTillioLock(operatorEm, 'tillio:operators:tn:org')(async () => {
      operatorEntered.release()
      await operatorRelease.promise
      throw failure
    })
    const operatorResult = expect(operator).rejects.toBe(failure)
    await operatorEntered.promise

    const pull = createTillioLock(pullEm, 'tillio:pull:other-tn:other-org')(async () => 'done')
    await flushMicrotasks()
    expect(pullTransactional).not.toHaveBeenCalled()

    operatorRelease.release()
    await operatorResult
    await expect(pull).resolves.toBe('done')
    expect(pullTransactional).toHaveBeenCalledTimes(1)
  })

  it('admits one holder per two pooled connections', async () => {
    const release = createLatch()
    const entered: string[] = []
    const runs = ['a', 'b', 'c'].map((name) => {
      const { em } = fakeEntityManager([], 4)
      return createTillioLock(em, tillioPullLockKey({ tenantId: name, organizationId: name }))(async () => {
        entered.push(name)
        await release.promise
        return name
      })
    })

    await flushMicrotasks()
    expect(entered).toEqual(['a', 'b'])

    release.release()
    await expect(Promise.all(runs)).resolves.toEqual(['a', 'b', 'c'])
    expect(entered).toEqual(['a', 'b', 'c'])
  })

  it('retries a busy key in a new transaction instead of waiting inside one', async () => {
    const order: string[] = []
    const { em, tx, transactional } = fakeEntityManager(order)
    tx.execute.mockResolvedValueOnce([{ locked: false }])

    await expect(createTillioLock(em, 'tillio:operators:tn:org')(async () => 'done')).resolves.toBe('done')
    expect(transactional).toHaveBeenCalledTimes(2)
    expect(tx.execute).toHaveBeenCalledTimes(3)
  })
})

describe('tillio lock keys', () => {
  it('scopes each lock to the tenant and the organization', () => {
    const scope = { tenantId: 'tn', organizationId: 'org' }
    expect(tillioOperatorLockKey(scope)).toBe('tillio:operators:tn:org')
    expect(tillioPullLockKey(scope)).toBe('tillio:pull:tn:org')
  })
})
