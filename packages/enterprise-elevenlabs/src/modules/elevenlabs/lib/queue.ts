import { createModuleQueue, type Queue } from '@open-mercato/queue'

export const ELEVENLABS_QUEUES = {
  ringTimeout: 'elevenlabs-ring-timeout',
  postCallFallback: 'elevenlabs-post-call-fallback',
  runSettlement: 'elevenlabs-run-settlement',
} as const

export type ElevenLabsQueueName = (typeof ELEVENLABS_QUEUES)[keyof typeof ELEVENLABS_QUEUES]

/** Payload of `elevenlabs-ring-timeout`: ids only, the conversation row is the source of truth. */
export type RingTimeoutJob = {
  conversationId: string
  tenantId: string
  organizationId: string
}

/** Payload of `elevenlabs-post-call-fallback` (`workers/post-call-fallback.ts` -> `lib/postCall/fallback.ts`). */
export type PostCallFallbackJob = {
  conversationId: string
  tenantId: string
  organizationId: string
}

/**
 * Payload of `elevenlabs-run-settlement`: re-settles the AO run of a conversation that is already
 * `declined` or `missed` after the synchronous settlement failed with a retryable error.
 */
export type RunSettlementJob = {
  conversationId: string
  tenantId: string
  organizationId: string
}

/** Delay before the first settlement retry; queue retries (attempts 5) back off from there. */
export const RUN_SETTLEMENT_RETRY_DELAY_MS = 5_000

const QUEUE_ATTEMPTS: Partial<Record<ElevenLabsQueueName, number>> = {
  [ELEVENLABS_QUEUES.runSettlement]: 5,
}

const queues = new Map<string, Queue<Record<string, unknown>>>()

export function getElevenLabsQueue(name: ElevenLabsQueueName): Queue<Record<string, unknown>> {
  const existing = queues.get(name)
  if (existing) return existing
  const created = createModuleQueue<Record<string, unknown>>(name, { concurrency: 5, attempts: QUEUE_ATTEMPTS[name] })
  queues.set(name, created)
  return created
}

export type ElevenLabsJobEnqueuer = {
  enqueueRingTimeout(job: RingTimeoutJob, delayMs: number): Promise<void>
  enqueuePostCallFallback(job: PostCallFallbackJob, delayMs: number, source?: 'client' | 'timeout'): Promise<void>
  enqueueRunSettlement(job: RunSettlementJob, delayMs: number): Promise<void>
}

export const defaultElevenLabsJobEnqueuer: ElevenLabsJobEnqueuer = {
  async enqueueRingTimeout(job, delayMs) {
    await getElevenLabsQueue(ELEVENLABS_QUEUES.ringTimeout).enqueue({ ...job }, { delayMs: Math.max(0, delayMs) })
  },
  async enqueuePostCallFallback(job, delayMs, source = 'client') {
    await getElevenLabsQueue(ELEVENLABS_QUEUES.postCallFallback).enqueue({ ...job }, {
      delayMs: Math.max(0, delayMs),
      coalesce: { key: `post-call-${source}-${job.conversationId}` },
    })
  },
  async enqueueRunSettlement(job, delayMs) {
    await getElevenLabsQueue(ELEVENLABS_QUEUES.runSettlement).enqueue({ ...job }, { delayMs: Math.max(0, delayMs) })
  },
}
