import type { EventBus, SubscriberContext } from '@open-mercato/events'
import { z } from 'zod'
import { requireTranslationEventScope } from './event-scope'

type TranslationReindexPayload = {
  entityType?: string
  entityId?: string
  tenantId?: string | null
  organizationId?: string | null
}

const recordIdSchema = z.guid()

export async function reindexTranslatedRecord(
  payload: TranslationReindexPayload,
  ctx: SubscriberContext,
): Promise<void> {
  const entityType = String(payload?.entityType || '')
  const entityId = String(payload?.entityId || '')
  if (!entityType || !entityId) return

  // Field labels are keyed by entity type and field key, without a single indexable record ID.
  if (entityType === 'entities:custom_field_def' && !recordIdSchema.safeParse(entityId).success) return

  const scope = requireTranslationEventScope(payload, ctx.eventScope)
  const bus = ctx.resolve<EventBus>('eventBus')
  await bus.emitEvent('query_index.upsert_one', {
    entityType,
    recordId: entityId,
    ...scope,
    translationRefresh: true,
  }, { ...scope, rethrowHandlerErrors: true })
}
