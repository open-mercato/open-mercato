jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback: string) => `${key}|${fallback}` }),
}))

import {
  baseCurrencyLockKey,
  enforceBaseCurrencyFence,
  listBaseCurrencyChangeGuards,
  lockBaseCurrencyScope,
  lockBaseCurrencyScopeShared,
  registerBaseCurrencyChangeGuard,
  unregisterBaseCurrencyChangeGuard,
  type BaseCurrencyChangeGuard,
} from '../baseCurrencyFence'

const scope = { tenantId: 't-1', organizationId: 'o-1' }

function fakeEm(afterIds: string[], inTransaction = true) {
  return {
    isInTransaction: jest.fn(() => inTransaction),
    execute: jest.fn(async (sql: string) => (sql.includes('from currencies') ? afterIds.map((id) => ({ id })) : [])),
  }
}

afterEach(() => {
  for (const guard of listBaseCurrencyChangeGuards()) unregisterBaseCurrencyChangeGuard(guard.id)
})

describe('base-currency guard registry', () => {
  it('registers by id, replaces on re-registration and lists in id order', () => {
    const check = jest.fn(async () => null)
    registerBaseCurrencyChangeGuard({ id: 'b', check })
    registerBaseCurrencyChangeGuard({ id: 'a', check })
    registerBaseCurrencyChangeGuard({ id: 'b', check })
    expect(listBaseCurrencyChangeGuards().map((guard) => guard.id)).toEqual(['a', 'b'])
  })

  it('is shared through globalThis, so a second copy of the module sees the same guards', async () => {
    registerBaseCurrencyChangeGuard({ id: 'shared', check: jest.fn(async () => null) })
    let isolated: typeof import('../baseCurrencyFence') | undefined
    jest.isolateModules(() => {
      isolated = jest.requireActual('../baseCurrencyFence')
    })
    expect(isolated!.listBaseCurrencyChangeGuards().map((guard) => guard.id)).toContain('shared')
  })
})

describe('locks', () => {
  it('takes the exclusive and the shared form of the same advisory lock key', async () => {
    const em = fakeEm([])
    await lockBaseCurrencyScope(em as never, scope)
    await lockBaseCurrencyScopeShared(em as never, scope)
    expect(em.execute.mock.calls[0]).toEqual(['select pg_advisory_xact_lock(hashtextextended(?, 0))', [baseCurrencyLockKey(scope)]])
    expect(em.execute.mock.calls[1]).toEqual(['select pg_advisory_xact_lock_shared(hashtextextended(?, 0))', [baseCurrencyLockKey(scope)]])
    expect(baseCurrencyLockKey(scope)).toBe('currencies:base:t-1:o-1')
  })

  it('refuses to lock outside a transaction', async () => {
    await expect(lockBaseCurrencyScopeShared(fakeEm([], false) as never, scope)).rejects.toThrow('[internal]')
  })
})

describe('enforceBaseCurrencyFence', () => {
  it('does not consult guards when the live base did not change', async () => {
    const check = jest.fn(async () => null)
    registerBaseCurrencyChangeGuard({ id: 'g', check })
    await enforceBaseCurrencyFence(fakeEm(['a']) as never, scope, ['a'], 'update')
    expect(check).not.toHaveBeenCalled()
  })

  it('passes the change to every guard and allows it when none refuses', async () => {
    const check = jest.fn(async () => null)
    registerBaseCurrencyChangeGuard({ id: 'g', check })
    const em = fakeEm(['b'])
    await enforceBaseCurrencyFence(em as never, scope, ['a'], 'create.undo')
    expect(check).toHaveBeenCalledWith(em, { ...scope, operation: 'create.undo', before: ['a'], after: ['b'] })
  })

  it('treats a base appearing or disappearing as a change', async () => {
    const check = jest.fn(async () => null)
    registerBaseCurrencyChangeGuard({ id: 'g', check })
    await enforceBaseCurrencyFence(fakeEm(['usd']) as never, scope, [], 'seed')
    await enforceBaseCurrencyFence(fakeEm([]) as never, scope, ['usd'], 'update')
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('throws the first refusal with its status, localized message and code', async () => {
    const refusing: BaseCurrencyChangeGuard = {
      id: 'a',
      check: jest.fn(async () => ({ status: 409, code: 'base_currency_locked', messageKey: 'x.key', messageFallback: 'Locked.' })),
    }
    const later = { id: 'b', check: jest.fn(async () => null) }
    registerBaseCurrencyChangeGuard(refusing)
    registerBaseCurrencyChangeGuard(later)
    await expect(enforceBaseCurrencyFence(fakeEm(['b']) as never, scope, ['a'], 'update')).rejects.toMatchObject({
      status: 409,
      body: { error: 'x.key|Locked.', code: 'base_currency_locked' },
    })
    expect(later.check).not.toHaveBeenCalled()
  })
})
