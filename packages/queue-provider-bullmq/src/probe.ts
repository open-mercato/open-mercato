import { failedProbe, type QueuePendingProbeOptions, type QueuePendingProbeResult } from '@open-mercato/queue-provider-kit/default-provider'
import type { RedisConnectionOptions } from '@open-mercato/queue-provider-kit/types'
import { bullMQOptions } from './prefix'

type BullMQModuleShape = {
  Queue: new <T>(name: string, opts: { connection: RedisConnectionOptions; prefix?: string }) => {
    getJobCounts: (...states: string[]) => Promise<Record<string, number>>
    close: () => Promise<void>
  }
}

let cachedBullMQ: BullMQModuleShape | null | undefined

async function loadBullMQ(): Promise<BullMQModuleShape | null> {
  if (cachedBullMQ !== undefined) return cachedBullMQ
  try {
    cachedBullMQ = (await import('bullmq')) as unknown as BullMQModuleShape
  } catch {
    cachedBullMQ = null
  }
  return cachedBullMQ
}

export async function probeAsyncQueue(
  queueName: string,
  options?: QueuePendingProbeOptions,
): Promise<QueuePendingProbeResult> {
  const bullmq = await loadBullMQ()
  if (!bullmq) {
    return failedProbe(queueName, 'async', new Error('bullmq is not installed'))
  }

  const { getRedisUrl, parseRedisUrl } = await import('@open-mercato/shared/lib/redis/connection')
  let connection = options?.connection
  if (!connection) {
    const url = getRedisUrl('QUEUE')
    if (!url) {
      return failedProbe(queueName, 'async', new Error('QUEUE Redis URL is not configured'))
    }
    connection = parseRedisUrl(url)
  } else if (connection.url) {
    connection = parseRedisUrl(connection.url)
  }

  let queue: InstanceType<BullMQModuleShape['Queue']> | null = null
  try {
    queue = new bullmq.Queue(queueName, bullMQOptions({ connection }))
    const counts = await queue.getJobCounts('waiting', 'delayed', 'active')
    const waiting = counts.waiting ?? 0
    const delayed = counts.delayed ?? 0
    const active = counts.active ?? 0
    return {
      queueName,
      strategy: 'async',
      ready: waiting,
      delayedFuture: delayed,
      active,
      error: false,
    }
  } catch (err) {
    return failedProbe(queueName, 'async', err)
  } finally {
    if (queue) {
      try {
        await queue.close()
      } catch {
        /* swallow shutdown errors — probe must not throw on cleanup */
      }
    }
  }
}

/** Reset the cached bullmq module reference. Test-only. */
export function __resetPendingProbeBullMQCache(): void {
  cachedBullMQ = undefined
}
