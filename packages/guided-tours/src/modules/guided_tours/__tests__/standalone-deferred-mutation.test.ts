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

  describe('timeout', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('rejects a waiting run when no runner is provided in time', async () => {
      const deferred = createDeferredRunMutation({ timeoutMs: 50 })
      const operation = jest.fn(async () => 'never')
      const pending = deferred.run({ operation, context: {} })
      const settled = expect(pending).rejects.toThrow('[internal]')
      jest.advanceTimersByTime(50)
      await settled
      expect(operation).not.toHaveBeenCalled()
      const guarded: GuardedRunMutation = jest.fn((input) => input.operation())
      deferred.provide(guarded)
      expect(guarded).not.toHaveBeenCalled()
    })

    it('defaults to a 10 second timeout and clears it once the runner arrives', async () => {
      const deferred = createDeferredRunMutation()
      const pending = deferred.run({ operation: async () => 'saved', context: {} })
      jest.advanceTimersByTime(9_999)
      deferred.provide((input) => input.operation())
      await expect(pending).resolves.toBe('saved')
      expect(jest.getTimerCount()).toBe(0)
    })

    it('rejects after the default 10 seconds', async () => {
      const deferred = createDeferredRunMutation()
      const pending = deferred.run({ operation: async () => 'saved', context: {} })
      const settled = expect(pending).rejects.toThrow('not provided in time')
      jest.advanceTimersByTime(10_000)
      await settled
    })
  })
})
