import type { SubscriberContext } from '@open-mercato/events'
import { cleanupEmailThreadSummariesForEntity } from '../lib/emailThreadSummaryStore'

export const metadata = {
  event: 'customers.interaction.deleted',
  persistent: true,
  id: 'customers:email-thread-summary-interaction-cleanup',
}

type InteractionDeletedPayload = {
  entityId?: string | null
  interactionType?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

/**
 * A deleted email changes what its person's thread summaries were built from,
 * so the person's stored summaries are dropped; they regenerate on demand.
 * Other interaction types never feed a summary and are ignored.
 */
export default async function handleEmailThreadSummaryInteractionDeleted(
  payload: InteractionDeletedPayload,
  ctx: SubscriberContext,
): Promise<void> {
  const interactionType = payload?.interactionType ?? null
  if (interactionType && interactionType !== 'email') return
  await cleanupEmailThreadSummariesForEntity(payload, ctx)
}
