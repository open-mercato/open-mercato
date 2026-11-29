import type { EntityManager } from '@mikro-orm/postgresql'
import { createTillioLock, tillioOperatorLockKey, tillioPullLockKey } from '../lib/locking'

type FakeTransaction = {
  execute: jest.Mock
  getConnection: jest.Mock
}

function fakeEntityManager(order: string[]): { em: EntityManager; tx: FakeTransaction } {
  const connectionExecute = jest.fn(async () => {
    order.push('lock-outside-transaction')
    return []
  })
  const tx: FakeTransaction = {
    execute: jest.fn(async () => {
      order.push('lock')
      return [{ locked: true }]
    }),
    getConnection: jest.fn(() => ({ execute: connectionExecute })),
  }
  const lockEm = {
    transactional: jest.fn(async (callback: (transaction: FakeTransaction) => Promise<unknown>) => {
      order.push('begin')
      const result = await callback(tx)
      order.push('commit')
      return result
    }),
  }
  const em = { fork: () => lockEm } as unknown as EntityManager
  return { em, tx }
}

describe('createTillioLock', () => {
  it('takes the advisory lock on the transaction that wraps the critical section', async () => {
    const order: string[] = []
    const { em, tx } = fakeEntityManager(order)
    const withLock = createTillioLock(em, 'tillio:pull:tn:org')

    const result = await withLock(async () => {
      order.push('run')
      return 'done'
    })

    expect(result).toBe('done')
    expect(tx.execute).toHaveBeenCalledWith('select pg_try_advisory_xact_lock(hashtext(?::text)) as locked', ['tillio:pull:tn:org'])
    expect(tx.getConnection).not.toHaveBeenCalled()
    expect(order).toEqual(['begin', 'lock', 'run', 'commit'])
  })

  it('ends the failed probe transaction without running the callback when the wait expires', async () => {
    const order: string[] = []
    const { em, tx } = fakeEntityManager(order)
    const callback = jest.fn()
    const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(15_000)
    tx.execute.mockImplementationOnce(async () => {
      order.push('lock')
      return [{ locked: false }]
    })

    try {
      await expect(createTillioLock(em, 'tillio:operators:tn:org')(callback))
        .rejects.toThrow('[internal] Tillio advisory lock wait deadline exceeded')
      expect(callback).not.toHaveBeenCalled()
      expect(order).toEqual(['begin', 'lock', 'commit'])
    } finally {
      clock.mockRestore()
    }
  })

  it('propagates a failure from the critical section so the transaction rolls back and releases the lock', async () => {
    const order: string[] = []
    const { em } = fakeEntityManager(order)
    const withLock = createTillioLock(em, 'tillio:operators:tn:org')

    await expect(
      withLock(async () => {
        throw new Error('[internal] boom')
      }),
    ).rejects.toThrow('boom')
    expect(order).toEqual(['begin', 'lock'])
  })
})

describe('tillio lock keys', () => {
  it('scopes each lock to the tenant and the organization', () => {
    const scope = { tenantId: 'tn', organizationId: 'org' }
    expect(tillioOperatorLockKey(scope)).toBe('tillio:operators:tn:org')
    expect(tillioPullLockKey(scope)).toBe('tillio:pull:tn:org')
  })
})
