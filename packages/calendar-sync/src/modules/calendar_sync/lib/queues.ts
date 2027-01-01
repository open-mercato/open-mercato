import { createRoutedQueueProducer } from '@open-mercato/queue'

export const CALENDAR_SYNC_QUEUES = {
  lifecycle: 'calendar-sync-lifecycle',
  inbound: 'calendar-sync-inbound',
  inboundWork: 'calendar-sync-inbound-work',
  demote: 'calendar-sync-demote',
  promote: 'calendar-sync-promote',
  outbound: 'calendar-sync-outbound',
  pollTick: 'calendar-sync-poll-tick',
  horizonRoll: 'calendar-sync-horizon-roll',
  statusCleanup: 'calendar-sync-status-cleanup',
} as const

export type LifecycleReconcileJobPayload = {
  channelId: string
  tenantId: string
  organizationId?: string | null
}

export type InboundSyncJobPayload = {
  connectionId: string
  tenantId: string
}

export type InboundWorkJobKind =
  | 'apply'
  | 'expand'
  | 'confirm'
  | 'recheck'
  | 'retire'
  | 'identity'
  | 'replace'

export type InboundWorkJobPayload = {
  kind: InboundWorkJobKind
  connectionId: string
  tenantId: string
  linkId?: string
  externalId?: string
  seriesExternalId?: string
  afterLinkId?: string
  recheckVersion?: number
  conferencePoll?: boolean
  attempt?: number
}

export type DemoteJobPayload = {
  interactionId: string
  organizationId: string
  tenantId: string
}

export type PromoteJobPayload = {
  meetingKey: string
  icalUid?: string
  instanceKey?: string
  organizationId: string
  tenantId: string
  externalEventId?: string
  entityId?: string
  trigger: 'match' | 'person_created' | 'manual' | 'link_existing'
}

export type OutboundJobPayload = {
  linkId: string
  connectionId: string
  tenantId: string
  organizationId: string
  interactionId?: string | null
  reason?: string
}

function enqueueOptions(key: string | null, delayMs?: number) {
  if (delayMs) return { delayMs }
  return key ? { coalesce: { key } } : {}
}

const producers = new Map<string, ReturnType<typeof createRoutedQueueProducer>>()

function producer(name: string) {
  const existing = producers.get(name)
  if (existing) return existing
  const queue = createRoutedQueueProducer(name)
  producers.set(name, queue)
  return queue
}

export async function enqueueLifecycleReconcile(
  payload: LifecycleReconcileJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.lifecycle)
  await queue.enqueue(payload, enqueueOptions(`channel:${payload.channelId}`, options?.delayMs))
}

export async function enqueueInboundSync(
  payload: InboundSyncJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.inbound)
  await queue.enqueue(payload, enqueueOptions(`connection:${payload.connectionId}`, options?.delayMs))
}

export async function enqueueInboundWork(
  payload: InboundWorkJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.inboundWork)
  const suffix = payload.linkId ?? payload.externalId ?? payload.seriesExternalId ?? 'default'
  const key = payload.kind === 'confirm' || payload.kind === 'recheck' || payload.afterLinkId
    ? null
    : `${payload.kind}:${payload.connectionId}:${suffix}`
  await queue.enqueue(payload, enqueueOptions(key, options?.delayMs))
}

export async function enqueueDemote(
  payload: DemoteJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.demote)
  await queue.enqueue(payload, enqueueOptions(`interaction:${payload.interactionId}`, options?.delayMs))
}

export async function enqueuePromote(
  payload: PromoteJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.promote)
  await queue.enqueue(payload, enqueueOptions(`meeting:${payload.organizationId}:${payload.meetingKey}:${payload.entityId ?? ''}`, options?.delayMs))
}

export async function enqueueOutbound(
  payload: OutboundJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = producer(CALENDAR_SYNC_QUEUES.outbound)
  await queue.enqueue(payload, enqueueOptions(`link:${payload.linkId}`, options?.delayMs))
}
