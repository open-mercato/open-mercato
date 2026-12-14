import { createModuleQueue, type Queue } from '@open-mercato/queue'

export const ELEVENLABS_QUEUES = {
  ringTimeout: 'elevenlabs-ring-timeout',
  postCallFallback: 'elevenlabs-post-call-fallback',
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

const queues = new Map<string, Queue<Record<string, unknown>>>()

export function getElevenLabsQueue(name: ElevenLabsQueueName): Queue<Record<string, unknown>> {
  const existing = queues.get(name)
  if (existing) return existing
  const created = createModuleQueue<Record<string, unknown>>(name, { concurrency: 5 })
  queues.set(name, created)
  return created
}

export type ElevenLabsJobEnqueuer = {
  enqueueRingTimeout(job: RingTimeoutJob, delayMs: number): Promise<void>
  enqueuePostCallFallback(job: PostCallFallbackJob, delayMs: number): Promise<void>
}

export const defaultElevenLabsJobEnqueuer: ElevenLabsJobEnqueuer = {
  async enqueueRingTimeout(job, delayMs) {
    await getElevenLabsQueue(ELEVENLABS_QUEUES.ringTimeout).enqueue({ ...job }, { delayMs: Math.max(0, delayMs) })
  },
  async enqueuePostCallFallback(job, delayMs) {
    await getElevenLabsQueue(ELEVENLABS_QUEUES.postCallFallback).enqueue({ ...job }, { delayMs: Math.max(0, delayMs) })
  },
}
