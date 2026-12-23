import type { GuardedRunMutation } from './persistence'

export const DEFERRED_MUTATION_TIMEOUT_MS = 10_000

export type DeferredRunMutation = {
  run: GuardedRunMutation
  provide: (runMutation: GuardedRunMutation | null) => void
}

type Waiter = {
  resolve: (runMutation: GuardedRunMutation) => void
  timer: ReturnType<typeof setTimeout>
}

export function createDeferredRunMutation(
  options: { timeoutMs?: number } = {},
): DeferredRunMutation {
  const timeoutMs = options.timeoutMs ?? DEFERRED_MUTATION_TIMEOUT_MS
  let current: GuardedRunMutation | null = null
  let waiters: Waiter[] = []
  const run: GuardedRunMutation = (input) => {
    if (current) return current(input)
    return new Promise<GuardedRunMutation>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          waiters = waiters.filter((item) => item !== waiter)
          reject(new Error('[internal] Guarded mutation runner was not provided in time'))
        }, timeoutMs),
      }
      waiters.push(waiter)
    }).then((runMutation) => runMutation(input))
  }
  return {
    run,
    provide: (runMutation) => {
      current = runMutation
      if (!runMutation) return
      const pending = waiters
      waiters = []
      pending.forEach((waiter) => {
        clearTimeout(waiter.timer)
        waiter.resolve(runMutation)
      })
    },
  }
}
