export type PostCommitEffect = () => Promise<void>

export type PostCommitEffects = {
  defer: (effect: PostCommitEffect) => void
}

export type PostCommitEffectsRunner = {
  effects: PostCommitEffects
  flush: () => Promise<void>
}

/**
 * Collects side effects (CRUD cache invalidations, event emits) that a service produces while
 * it runs inside a caller's transaction, so the caller can run them only after that
 * transaction commits. `flush` runs every deferred effect in order, then rethrows the first
 * failure; a second `flush` runs nothing.
 */
export function createPostCommitEffects(): PostCommitEffectsRunner {
  let pending: PostCommitEffect[] = []
  return {
    effects: {
      defer: (effect) => {
        pending.push(effect)
      },
    },
    flush: async () => {
      const toRun = pending
      pending = []
      const failures: unknown[] = []
      for (const effect of toRun) {
        try {
          await effect()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) throw failures[0]
    },
  }
}

export async function runOrDefer(postCommit: PostCommitEffects | undefined, effect: PostCommitEffect): Promise<void> {
  if (postCommit) {
    postCommit.defer(effect)
    return
  }
  await effect()
}
