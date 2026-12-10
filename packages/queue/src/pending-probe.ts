import type { QueuePendingProbeOptions, QueuePendingProbeResult } from '@open-mercato/queue-provider-kit/default-provider'
import { loadRegisteredDefaultQueueProvider, resolveQueueSelection } from './driver-runtime'
import type { QueueStrategyType } from './types'

export type { QueuePendingProbeOptions, QueuePendingProbeResult } from '@open-mercato/queue-provider-kit/default-provider'

let resetBullMQCache: (() => void) | undefined

/** Read-only probe that queries the selected default strategy without starting a worker. */
export async function getQueuePendingProbe(
  queueName: string,
  strategy?: QueueStrategyType,
  options?: QueuePendingProbeOptions,
): Promise<QueuePendingProbeResult> {
  const resolvedStrategy = strategy ?? resolveQueueSelection().baseline
  if (resolvedStrategy === 'async') {
    const registration = await loadRegisteredDefaultQueueProvider('async')
    if (registration) {
      return registration.driver.probe(queueName, {
        connection: options?.connection ?? registration.settings?.connection,
      })
    }
    const { queueDriver, __resetPendingProbeBullMQCache } = await import('@open-mercato/queue-provider-bullmq')
    resetBullMQCache = __resetPendingProbeBullMQCache
    return queueDriver.probe(queueName, options)
  }

  const registration = await loadRegisteredDefaultQueueProvider('local')
  if (registration) {
    return registration.driver.probe(queueName, {
      baseDir: options?.baseDir ?? registration.settings?.baseDir,
    })
  }
  const { queueDriver } = await import('@open-mercato/queue-provider-local')
  return queueDriver.probe(queueName, options)
}

/** Reset the cached default BullMQ probe module for tests. */
export function __resetPendingProbeBullMQCache(): void {
  resetBullMQCache?.()
}
