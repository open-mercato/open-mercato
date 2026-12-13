import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events'
import { requireTranslationEventScope } from '../lib/event-scope'
import { purgeOrphanedTranslations, type TranslationCleanupScope } from '../lib/orphaned-translations'

export const metadata = {
  event: 'translations.translation.cleanup_requested',
  persistent: true,
  id: 'translations-retry-cleanup',
}

export default async function handle(
  payload: TranslationCleanupScope,
  ctx: SubscriberContext,
): Promise<void> {
  const scope = requireTranslationEventScope(payload, ctx.eventScope)
  await purgeOrphanedTranslations(ctx.resolve<EntityManager>('em'), {
    entityType: payload.entityType,
    recordId: payload.recordId,
    ...scope,
  })
}
