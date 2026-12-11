<<<<<<< HEAD
import { readTriggerProviderNextRun } from './triggerProviderOps.js'
=======
import { resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('scheduler').child({ component: 'next-run-sync' })
>>>>>>> 4c5daac609 (feat(redis): optional global Redis key prefix (REDIS_KEY_PREFIX) (#11933))

export const BULLMQ_NEXT_RUN_READ_TIMEOUT_MS = 2000

export type BullmqNextRun = {
  nextRunAt: Date
  pattern?: string
  every?: number
  timezone?: string
}

/**
 * Reads the instant the active async trigger provider (BullMQ by default)
 * will fire a schedule next. Delegates through the scheduler trigger-provider
 * seam so explicit provider configuration is honored and no route/helper opens
 * a standalone BullMQ client directly.
 */
export async function readBullmqNextRun(
  scheduleId: string,
  timeoutMs: number = BULLMQ_NEXT_RUN_READ_TIMEOUT_MS,
): Promise<BullmqNextRun | null> {
<<<<<<< HEAD
  return readTriggerProviderNextRun(scheduleId, timeoutMs)
=======
  const { Queue } = await import('bullmq')
  const queue = new Queue('scheduler-execution', bullMQOptions({
    connection: resolveQueueRedisConnection(),
  })) as unknown as BullNextRunQueue
  let lastConnectionError: Error | undefined
  queue.on('error', (error) => {
    lastConnectionError = error
  })

  let timer: NodeJS.Timeout | undefined
  let timedOut = false
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error(
        `[internal] Timed out after ${timeoutMs}ms reading the BullMQ job scheduler`,
        lastConnectionError ? { cause: lastConnectionError } : undefined,
      ))
    }, timeoutMs)
  })
  const read = readAndClose(queue, scheduleId)

  try {
    return await Promise.race([read, deadline])
  } catch (error) {
    if (timedOut) {
      queue.close().catch(() => undefined)
      queue.disconnect().catch(() => undefined)
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
>>>>>>> 4c5daac609 (feat(redis): optional global Redis key prefix (REDIS_KEY_PREFIX) (#11933))
}
