import { AsyncLocalStorage } from 'node:async_hooks'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '../logger'
import { getTelemetryRuntime } from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'transaction-lifetime' })

export type TransactionOutcome = 'committed' | 'rolled_back'

const transactionLifetimeBrand: unique symbol = Symbol('open-mercato.transaction-lifetime')

export type TransactionLifetime = {
  readonly [transactionLifetimeBrand]: true
}

type ActiveTransactionLifetime = TransactionLifetime & {
  allowCompletionCallbacks: boolean
  completionCallbacks: Set<(outcome: TransactionOutcome) => void | Promise<void>>
}

const transactionStorageKey = Symbol.for('openMercato.command-transaction-lifetime')
const registry = globalThis as typeof globalThis & {
  [transactionStorageKey]?: AsyncLocalStorage<Map<object, ActiveTransactionLifetime>>
}
const activeTransactionLifetimes = (registry[transactionStorageKey] ??= new AsyncLocalStorage())

export function beginTransactionLifetime(em: EntityManager, options?: { allowCompletionCallbacks?: boolean }): TransactionLifetime {
  const key = em as object
  const currentLifetimes = activeTransactionLifetimes.getStore()
  if (currentLifetimes?.has(key)) {
    throw new Error('[internal] Transaction lifetime already active for EntityManager')
  }
  const lifetime: ActiveTransactionLifetime = {
    [transactionLifetimeBrand]: true,
    allowCompletionCallbacks: options?.allowCompletionCallbacks !== false,
    completionCallbacks: new Set(),
  }
  const scopedLifetimes = new Map(currentLifetimes)
  scopedLifetimes.set(key, lifetime)
  activeTransactionLifetimes.enterWith(scopedLifetimes)
  return lifetime
}

export function getTransactionLifetime(em: EntityManager): TransactionLifetime | null {
  return activeTransactionLifetimes.getStore()?.get(em as object) ?? null
}

export function ownsTransactionLifetime(
  em: EntityManager,
  lifetime: TransactionLifetime | null | undefined,
): lifetime is TransactionLifetime {
  return lifetime != null && activeTransactionLifetimes.getStore()?.get(em as object) === lifetime
}

export function onTransactionLifetimeComplete(
  em: EntityManager,
  callback: (outcome: TransactionOutcome) => void | Promise<void>,
): void {
  const lifetime = activeTransactionLifetimes.getStore()?.get(em as object)
  if (!lifetime) {
    throw new Error('[internal] Transaction-owned state requires an active transaction lifetime')
  }
  if (!lifetime.allowCompletionCallbacks) throw new Error('[internal] Safe recovery requires materialized completion stages')
  lifetime.completionCallbacks.add(callback)
}

export async function completeTransactionLifetime(
  em: EntityManager,
  lifetimeToken: TransactionLifetime,
  outcome: TransactionOutcome,
): Promise<void> {
  const key = em as object
  const currentLifetimes = activeTransactionLifetimes.getStore()
  const lifetime = currentLifetimes?.get(key)
  if (!currentLifetimes || !lifetime || lifetime !== lifetimeToken) {
    throw new Error('[internal] Transaction lifetime mismatch for EntityManager')
  }
  currentLifetimes.delete(key)
  const failures: unknown[] = []
  for (const callback of lifetime.completionCallbacks) {
    try {
      await callback(outcome)
    } catch (err) {
      failures.push(err)
    }
  }
  for (const err of failures) {
    try {
      logger.error('Transaction completion callback failed', { outcome, failures: failures.length, err })
    } catch {}
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'shared',
        code: 'shared.transaction_completion_callback_failed',
        attributes: { outcome },
      })
    } catch {}
  }
}

export function discardUnknownTransactionLifetime(em: EntityManager, token: TransactionLifetime): void {
  const lifetimes = activeTransactionLifetimes.getStore()
  const lifetime = lifetimes?.get(em as object)
  if (!lifetime || lifetime !== token || lifetime.completionCallbacks.size) throw new Error('[internal] Unknown recovery transaction has live callbacks')
  lifetimes?.delete(em as object)
}
