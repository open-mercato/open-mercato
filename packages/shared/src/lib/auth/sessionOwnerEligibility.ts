import type { EntityManager } from '@mikro-orm/postgresql'

export type SessionOwnerEligibilityScope = {
  userId: string
  tenantId: string | null
  organizationId: string | null
}

export type SessionOwnerEligibilityChecker = (
  em: EntityManager,
  scope: SessionOwnerEligibilityScope,
) => Promise<boolean>

// Kept on globalThis so every copy of this module across Next.js server bundles,
// workers, and standalone MCP processes observes the same registered checkers.
const GLOBAL_KEY = Symbol.for('@open-mercato/shared.sessionOwnerEligibilityCheckers')

type CheckerStore = Map<string, SessionOwnerEligibilityChecker>

function getCheckerStore(): CheckerStore {
  const globals = globalThis as Record<symbol, CheckerStore | undefined>
  let store = globals[GLOBAL_KEY]
  if (!store) {
    store = new Map()
    globals[GLOBAL_KEY] = store
  }
  return store
}

/**
 * Register a live-eligibility predicate for owners of session-bound API keys.
 * Checkers run in registration order; returning `false` rejects the owner, and
 * thrown errors propagate so callers fail closed (or treat transient DB errors
 * as retryable). Keyed by `id` so repeated bootstrap/HMR registrations replace
 * in place without stacking duplicates.
 */
export function registerSessionOwnerEligibilityChecker(
  id: string,
  checker: SessionOwnerEligibilityChecker,
): () => void {
  const store = getCheckerStore()
  store.set(id, checker)
  return () => {
    if (store.get(id) === checker) {
      store.delete(id)
    }
  }
}

export function unregisterSessionOwnerEligibilityChecker(id: string): void {
  getCheckerStore().delete(id)
}

export async function isSessionOwnerEligibleByCheckers(
  em: EntityManager,
  scope: SessionOwnerEligibilityScope,
): Promise<boolean> {
  const store = getCheckerStore()
  for (const checker of store.values()) {
    if (!(await checker(em, scope))) {
      return false
    }
  }
  return true
}

export function resetSessionOwnerEligibilityCheckersForTests(): void {
  getCheckerStore().clear()
}
