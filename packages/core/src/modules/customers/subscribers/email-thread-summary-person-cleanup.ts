import type { SubscriberContext } from '@open-mercato/events'
import { cleanupEmailThreadSummariesForEntity } from '../lib/emailThreadSummaryStore'

export const metadata = {
  event: 'customers.person.deleted',
  persistent: true,
  id: 'customers:email-thread-summary-person-cleanup',
}

type PersonDeletedPayload = {
  id?: string | null
  entityId?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

/**
 * Drops a deleted person's stored summaries. The event's `id` is the person
 * profile id; the summaries are keyed by `entityId`.
 */
export default async function handleEmailThreadSummaryPersonDeleted(
  payload: PersonDeletedPayload,
  ctx: SubscriberContext,
): Promise<void> {
  await cleanupEmailThreadSummariesForEntity({ ...payload, interactionType: null }, ctx)
}
