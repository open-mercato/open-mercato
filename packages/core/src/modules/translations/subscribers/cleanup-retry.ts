import type { EntityManager } from '@mikro-orm/postgresql'
import { purgeOrphanedTranslations, type TranslationCleanupScope } from '../lib/orphaned-translations'

export const metadata = {
  event: 'translations.translation.cleanup_requested',
  persistent: true,
  id: 'translations-retry-cleanup',
}

export default async function handle(
  scope: TranslationCleanupScope,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  await purgeOrphanedTranslations(ctx.resolve<EntityManager>('em'), scope)
}
