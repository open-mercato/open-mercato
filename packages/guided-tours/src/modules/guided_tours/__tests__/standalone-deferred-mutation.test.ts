import { createDeferredRunMutation } from '../runtime/standalone/deferred-mutation'
import type { GuardedRunMutation } from '../runtime/standalone/persistence'

describe('createDeferredRunMutation', () => {
  it('waits for the guarded runner instead of running the operation unguarded', async () => {
    const deferred = createDeferredRunMutation()
    const operation = jest.fn(async () => 'saved')
    const pending = deferred.run({ operation, context: {} })
    await Promise.resolve()
    expect(operation).not.toHaveBeenCalled()
    const guarded: GuardedRunMutation = jest.fn((input) => input.operation())
    deferred.provide(guarded)
    await expect(pending).resolves.toBe('saved')
    expect(guarded).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledTimes(1)
  })

  it('runs through the provided guarded runner immediately once available', async () => {
    const deferred = createDeferredRunMutation()
    const guarded: GuardedRunMutation = jest.fn((input) => input.operation())
    deferred.provide(guarded)
    await expect(deferred.run({ operation: async () => 1, context: {} })).resolves.toBe(1)
    expect(guarded).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting after the runner is withdrawn', async () => {
    const deferred = createDeferredRunMutation()
    const guarded: GuardedRunMutation = jest.fn((input) => input.operation())
    deferred.provide(guarded)
    deferred.provide(null)
    const operation = jest.fn(async () => 'later')
    const pending = deferred.run({ operation, context: {} })
    await Promise.resolve()
    expect(operation).not.toHaveBeenCalled()
    deferred.provide(guarded)
    await expect(pending).resolves.toBe('later')
  })
})
