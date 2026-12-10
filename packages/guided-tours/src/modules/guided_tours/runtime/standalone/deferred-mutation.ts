import type { GuardedRunMutation } from './persistence'

export type DeferredRunMutation = {
  run: GuardedRunMutation
  provide: (runMutation: GuardedRunMutation | null) => void
}

export function createDeferredRunMutation(): DeferredRunMutation {
  let current: GuardedRunMutation | null = null
  let waiters: Array<(runMutation: GuardedRunMutation) => void> = []
  const run: GuardedRunMutation = (input) => {
    if (current) return current(input)
    return new Promise<GuardedRunMutation>((resolve) => {
      waiters.push(resolve)
    }).then((runMutation) => runMutation(input))
  }
  return {
    run,
    provide: (runMutation) => {
      current = runMutation
      if (!runMutation) return
      const pending = waiters
      waiters = []
      pending.forEach((resolve) => resolve(runMutation))
    },
  }
}
