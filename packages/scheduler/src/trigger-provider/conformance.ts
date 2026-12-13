import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  type SchedulerTriggerProvider,
} from './types.js'

/**
 * Conformance check helper for first-party and third-party scheduler trigger
 * provider implementations.
 */
export function assertSchedulerTriggerProviderContract(provider: SchedulerTriggerProvider): void {
  if (provider.contractVersion !== SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION) {
    throw new Error(`[internal] Expected contractVersion ${SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION}, got ${String(provider.contractVersion)}`)
  }
  if (!provider.id || typeof provider.id !== 'string') {
    throw new Error('[internal] Provider must declare a non-empty id')
  }
  if (!provider.packageVersion || typeof provider.packageVersion !== 'string') {
    throw new Error('[internal] Provider must declare a non-empty packageVersion')
  }
  if (provider.edition !== 'oss' && provider.edition !== 'enterprise') {
    throw new Error(`[internal] Unsupported edition: ${String(provider.edition)}`)
  }
  if (typeof provider.capabilities?.activeClock !== 'boolean') {
    throw new Error('[internal] Provider must declare capabilities.activeClock')
  }
  if (
    provider.capabilities.requiredExecutionBaseline !== 'async'
    && provider.capabilities.requiredExecutionBaseline !== 'local'
  ) {
    throw new Error('[internal] Provider must declare capabilities.requiredExecutionBaseline')
  }
  if (typeof provider.reconcile !== 'function') {
    throw new Error('[internal] Provider must implement reconcile(change)')
  }
  if (typeof provider.getNextRun !== 'function') {
    throw new Error('[internal] Provider must implement getNextRun(ref)')
  }
  if (typeof provider.checkHealth !== 'function') {
    throw new Error('[internal] Provider must implement checkHealth()')
  }
  if (typeof provider.close !== 'function') {
    throw new Error('[internal] Provider must implement close()')
  }
  if (provider.capabilities.activeClock && typeof provider.start !== 'function') {
    throw new Error('[internal] Active-clock provider must implement start({ signal, callbacks })')
  }
}
