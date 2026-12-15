import { createQueue } from '@open-mercato/queue'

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
  recheckVersion?: number
  attempt?: number
}

export type DemoteJobPayload = {
  interactionId: string
  organizationId: string
  tenantId: string
}

export type PromoteJobPayload = {
  meetingKey: string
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

function getQueueStrategy(): 'local' | 'async' {
  return process.env.QUEUE_STRATEGY === 'async' ? 'async' : 'local'
}

export async function enqueueLifecycleReconcile(
  payload: LifecycleReconcileJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<LifecycleReconcileJobPayload>(CALENDAR_SYNC_QUEUES.lifecycle, getQueueStrategy())
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `channel:${payload.channelId}` },
  } as never)
}

export async function enqueueInboundSync(
  payload: InboundSyncJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<InboundSyncJobPayload>(CALENDAR_SYNC_QUEUES.inbound, getQueueStrategy())
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `connection:${payload.connectionId}` },
  } as never)
}

export async function enqueueInboundWork(
  payload: InboundWorkJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<InboundWorkJobPayload>(CALENDAR_SYNC_QUEUES.inboundWork, getQueueStrategy())
  const suffix = payload.linkId ?? payload.externalId ?? payload.seriesExternalId ?? 'default'
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `${payload.kind}:${payload.connectionId}:${suffix}` },
  } as never)
}

export async function enqueueDemote(
  payload: DemoteJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<DemoteJobPayload>(CALENDAR_SYNC_QUEUES.demote, getQueueStrategy())
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `interaction:${payload.interactionId}` },
  } as never)
}

export async function enqueuePromote(
  payload: PromoteJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<PromoteJobPayload>(CALENDAR_SYNC_QUEUES.promote, getQueueStrategy())
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `meeting:${payload.organizationId}:${payload.meetingKey}` },
  } as never)
}

export async function enqueueOutbound(
  payload: OutboundJobPayload,
  options?: { delayMs?: number },
): Promise<void> {
  const queue = createQueue<OutboundJobPayload>(CALENDAR_SYNC_QUEUES.outbound, getQueueStrategy())
  await queue.enqueue(payload, {
    ...(options?.delayMs ? { delayMs: options.delayMs } : {}),
    coalesce: { key: `link:${payload.linkId}` },
  } as never)
}
