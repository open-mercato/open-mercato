import type { EntityManager } from '@mikro-orm/postgresql'
import { runInOwnedRequestScope } from '../../di/request-scope'
import type { ResolvedEncryptionPolicy } from '../policyMemo'

type PolicyMemoModule = typeof import('../policyMemo')

const STATE_SYMBOL = Symbol.for('@open-mercato/shared.encryptionPolicyMemoState')

async function loadFreshPolicyMemoModule(): Promise<PolicyMemoModule> {
  jest.resetModules()
  return import('../policyMemo')
}

function createFakeEntityManager(): EntityManager {
  return {
    getTransactionContext: () => undefined,
  } as unknown as EntityManager
}

function makePolicy(field: string): ResolvedEncryptionPolicy {
  return {
    map: null,
    fields: [{ field }],
  }
}

describe('encryption policyMemo cross-chunk coherence', () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[STATE_SYMBOL]
    jest.resetModules()
  })

  it('shares policyMemoGeneration across duplicate module instances without wiping request memos', async () => {
    const copyA = await loadFreshPolicyMemoModule()
    const copyB = await loadFreshPolicyMemoModule()
    expect(copyA).not.toBe(copyB)

    const em = createFakeEntityManager()
    const loadPolicy = jest.fn(async () => makePolicy('email'))
    const loadScopeRows = jest.fn(async () => [{ entity_id: 'customers:customer_entity' }])

    // Invalidate in chunk A before the request starts (e.g., seeding/setup or a map write).
    copyA.invalidateEncryptionPolicyMemos()

    await runInOwnedRequestScope(async () => {
      const first = await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })
      const second = await copyB.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })
      const third = await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })

      expect(first).toEqual(makePolicy('email'))
      expect(second).toBe(first)
      expect(third).toBe(first)
      expect(loadPolicy).toHaveBeenCalledTimes(1)

      const scopeFromB = await copyB.resolveMemoizedEncryptionScopeRows('scope:tenant:org', em, loadScopeRows, {
        requestScopeKey: 'tenant:org',
      })
      const scopeFromA = await copyA.resolveMemoizedEncryptionScopeRows('scope:tenant:org', em, loadScopeRows, {
        requestScopeKey: 'tenant:org',
      })

      expect(scopeFromB).toEqual([{ entity_id: 'customers:customer_entity' }])
      expect(scopeFromA).toBe(scopeFromB)
      expect(loadScopeRows).toHaveBeenCalledTimes(1)

      // Mid-request invalidation from chunk B retires the shared memo for both chunks once.
      copyB.invalidateEncryptionPolicyMemos()

      await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })
      await copyB.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })

      expect(loadPolicy).toHaveBeenCalledTimes(2)
    })

    const sharedState = (globalThis as Record<symbol, unknown>)[STATE_SYMBOL] as {
      policyMemos: WeakMap<object, unknown>
      generation: number
    } | undefined
    expect(sharedState).toBeDefined()
    expect(sharedState?.policyMemos).toBeInstanceOf(WeakMap)
    expect(sharedState?.generation).toBe(2)
  })

  it('shares policyMemos WeakMap across duplicate module instances so unit-of-work invalidation propagates', async () => {
    const copyA = await loadFreshPolicyMemoModule()
    const copyB = await loadFreshPolicyMemoModule()
    expect(copyA).not.toBe(copyB)

    const em = createFakeEntityManager()
    let version = 0
    const loadPolicy = jest.fn(async () => makePolicy(`field_${++version}`))

    const initial = await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)
    const fromCopyB = await copyB.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)

    expect(fromCopyB).toBe(initial)
    expect(copyA.getEncryptionPolicyMemo(em)).toBe(copyB.getEncryptionPolicyMemo(em))
    expect(loadPolicy).toHaveBeenCalledTimes(1)

    // Forgetting from chunk B clears the unit-of-work entry populated by chunk A.
    copyB.forgetUnitOfWorkEncryptionPolicyMemo(em)

    const afterForget = await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)
    expect(afterForget).toEqual(makePolicy('field_2'))
    expect(loadPolicy).toHaveBeenCalledTimes(2)

    // Invalidating generation from chunk A retires the unit-of-work entry for chunk B too.
    copyA.invalidateEncryptionPolicyMemos()

    const afterInvalidate = await copyB.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)
    expect(afterInvalidate).toEqual(makePolicy('field_3'))
    expect(loadPolicy).toHaveBeenCalledTimes(3)
  })

  it('clears both shared unit-of-work and request-scoped memos via forgetEncryptionPolicyMemo across chunks', async () => {
    const copyA = await loadFreshPolicyMemoModule()
    const copyB = await loadFreshPolicyMemoModule()
    const em = createFakeEntityManager()
    let version = 0
    const loadPolicy = jest.fn(async () => makePolicy(`field_${++version}`))

    await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)
    expect(loadPolicy).toHaveBeenCalledTimes(1)

    await runInOwnedRequestScope(async () => {
      await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })
      expect(loadPolicy).toHaveBeenCalledTimes(2)

      copyB.forgetEncryptionPolicyMemo(em)

      await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy, {
        requestScopeKey: 'tenant:org',
      })
      expect(loadPolicy).toHaveBeenCalledTimes(3)
    })

    // Unit-of-work entry was also forgotten by chunk B.
    await copyA.resolveMemoizedEncryptionPolicy('tenant:org:entity', em, loadPolicy)
    expect(loadPolicy).toHaveBeenCalledTimes(4)
  })
})
