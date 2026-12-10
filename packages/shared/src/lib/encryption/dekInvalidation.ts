import { createLogger } from '../logger'
import { getTelemetryRuntime } from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'kms' })

export type DekInvalidationListener = (tenantId: string) => void

const DEK_INVALIDATION_LISTENERS_KEY = Symbol.for('@open-mercato/shared/dek-invalidation-listeners')

function getDekInvalidationListeners(): Set<DekInvalidationListener> {
  const state = globalThis as Record<symbol, unknown>
  let listeners = state[DEK_INVALIDATION_LISTENERS_KEY] as Set<DekInvalidationListener> | undefined
  if (!listeners) {
    listeners = new Set<DekInvalidationListener>()
    state[DEK_INVALIDATION_LISTENERS_KEY] = listeners
  }
  return listeners
}

export function registerDekInvalidationListener(listener: DekInvalidationListener): () => void {
  const listeners = getDekInvalidationListeners()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyDekInvalidated(tenantId: string): void {
  for (const listener of getDekInvalidationListeners()) {
    try {
      listener(tenantId)
    } catch (err) {
      logger.warn('DEK invalidation listener failed', { err })
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'encryption',
          code: 'encryption.dek_invalidation_listener_failed',
        })
      } catch {
        // Telemetry reporting must not break DEK invalidation propagation.
      }
    }
  }
}
