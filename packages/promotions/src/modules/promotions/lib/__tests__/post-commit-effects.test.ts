import { createPostCommitEffects, runOrDefer } from '../post-commit-effects'

describe('createPostCommitEffects', () => {
  it('runs deferred effects in order only on flush, and only once', async () => {
    const calls: string[] = []
    const runner = createPostCommitEffects()
    runner.effects.defer(async () => {
      calls.push('first')
    })
    runner.effects.defer(async () => {
      calls.push('second')
    })

    expect(calls).toEqual([])
    await runner.flush()
    expect(calls).toEqual(['first', 'second'])
    await runner.flush()
    expect(calls).toEqual(['first', 'second'])
  })

  it('runs every effect even when one fails, then rethrows the first failure', async () => {
    const calls: string[] = []
    const runner = createPostCommitEffects()
    runner.effects.defer(async () => {
      throw new Error('[internal] first failure')
    })
    runner.effects.defer(async () => {
      throw new Error('[internal] second failure')
    })
    runner.effects.defer(async () => {
      calls.push('third')
    })

    await expect(runner.flush()).rejects.toThrow('[internal] first failure')
    expect(calls).toEqual(['third'])
  })
})

describe('runOrDefer', () => {
  it('runs the effect at once without a collector', async () => {
    const effect = jest.fn(async () => undefined)
    await runOrDefer(undefined, effect)
    expect(effect).toHaveBeenCalledTimes(1)
  })

  it('defers the effect to the collector when one is given', async () => {
    const effect = jest.fn(async () => undefined)
    const runner = createPostCommitEffects()
    await runOrDefer(runner.effects, effect)
    expect(effect).not.toHaveBeenCalled()
    await runner.flush()
    expect(effect).toHaveBeenCalledTimes(1)
  })
})
