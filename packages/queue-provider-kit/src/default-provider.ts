import type { Queue, QueueOptions, QueueStrategyType, RedisConnectionOptions } from './types'

export type QueuePendingProbeOptions = {
  connection?: RedisConnectionOptions
  baseDir?: string
}

export type QueuePendingProbeResult = {
  queueName: string
  strategy: QueueStrategyType
  /** Number of jobs ready to process now. */
  ready: number
  /** Number of jobs scheduled for the future. */
  delayedFuture: number
  /** Number of active jobs visible to the probe. */
  active: number
  /** The probe could not query storage. */
  error: boolean
  errorMessage?: string
}

export type DefaultQueueDriver<Strategy extends QueueStrategyType> = {
  contractVersion: 1
  edition: 'oss'
  strategy: Strategy
  packageVersion: string
  createQueue<T = unknown>(name: string, options?: QueueOptions<Strategy, T>): Queue<T>
  probe(name: string, options?: QueuePendingProbeOptions): Promise<QueuePendingProbeResult>
  resourceIdentity<T = unknown>(name: string, options?: QueueOptions<Strategy, T>): Promise<string>
}

export function emptyProbe(queueName: string, strategy: QueueStrategyType): QueuePendingProbeResult {
  return { queueName, strategy, ready: 0, delayedFuture: 0, active: 0, error: false }
}

export function failedProbe(queueName: string, strategy: QueueStrategyType, error: unknown): QueuePendingProbeResult {
  return {
    ...emptyProbe(queueName, strategy),
    error: true,
    errorMessage: error instanceof Error ? error.message : String(error),
  }
}
