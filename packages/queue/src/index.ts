/**
 * @open-mercato/queue
 *
 * Multi-strategy job queue package supporting local (file-based) and async (BullMQ) strategies.
 *
 * @example
 * ```typescript
 * import { createQueue } from '@open-mercato/queue'
 *
 * // Create a local queue
 * const queue = createQueue<{ userId: string }>('my-queue', 'local')
 *
 * // Enqueue a job
 * await queue.enqueue({ userId: '123' })
 *
 * // Process jobs
 * await queue.process(async (job, ctx) => {
 *   console.log(`Processing job ${ctx.jobId}:`, job.payload)
 * })
 * ```
 */

export * from './types'
export { createQueue, createModuleQueue, createRoutedQueueProducer, resolveQueueStrategy, resolveQueueStrategySetting } from './factory'
export { bullMQOptions, getBullMQPrefix } from './bullmqOptions'
export {
  QueueIntrospectionUnavailableError,
  QUEUE_FAILURE_CODES,
  classifyFailureReason,
  resolveJobType,
} from './introspection'
export type { QueueFailureCode } from './introspection'

// Worker utilities
export * from './worker/registry'
export { runWorker, createRoutedHandler } from './worker/runner'

// Lightweight pending-job probes used by the lazy auto-spawn supervisor.
export { getQueuePendingProbe } from './pending-probe'
export type { QueuePendingProbeOptions, QueuePendingProbeResult } from './pending-probe'
