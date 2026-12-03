import { createModuleQueue, type Queue } from '@open-mercato/queue'

export interface TeamsDeliveryJob {
  deliveryId: string
  tenantId: string
  organizationId: string | null
}

export const TEAMS_DELIVERIES_QUEUE = 'teams-deliveries'

const queues = new Map<string, Queue<TeamsDeliveryJob>>()

export function getTeamsQueue(queueName: string = TEAMS_DELIVERIES_QUEUE): Queue<TeamsDeliveryJob> {
  const existing = queues.get(queueName)
  if (existing) return existing
  // Producer side only: worker concurrency comes from send-teams.worker metadata or `--concurrency`.
  const created = createModuleQueue<TeamsDeliveryJob>(queueName)
  queues.set(queueName, created)
  return created
}

/** Enqueue only; the auto-discovered send worker owns the send. Never boots a consumer from the request path. */
export async function enqueueTeamsDelivery(job: TeamsDeliveryJob, delayMs?: number): Promise<string> {
  return getTeamsQueue().enqueue(job, delayMs && delayMs > 0 ? { delayMs } : undefined)
}
