import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitTranslationsEvent } from '../events'
import { purgeOrphanedTranslations, type TranslationCleanupScope } from '../lib/orphaned-translations'

const logger = createLogger('translations').child({ component: 'cleanup' })

export const metadata = { event: 'query_index.delete_one', persistent: false }

export default async function handle(
  payload: Partial<TranslationCleanupScope> & { translationsHandled?: boolean },
  ctx: { resolve: <T = unknown>(name: string) => T },
) {
  if (payload?.translationsHandled === true) return
  const entityType = String(payload?.entityType || '')
  const recordId = String(payload?.recordId || '')
  if (!entityType || !recordId) return

  const organizationId = payload?.organizationId ?? null
  const tenantId = payload?.tenantId ?? null
  const scope = { entityType, recordId, organizationId, tenantId }

  try {
    await purgeOrphanedTranslations(ctx.resolve<EntityManager>('em'), scope)
  } catch (error) {
    logger.warn('Failed to clean up translations', { err: error, entityType, recordId })
    getTelemetryRuntime()?.reportError(error, {
      module: 'translations',
      code: 'translations.cleanup_failed',
      attributes: { entityType },
    })
    try {
      await emitTranslationsEvent('translations.translation.cleanup_requested', scope, {
        persistent: true,
        tenantId,
        organizationId,
      })
    } catch (enqueueError) {
      logger.error('Failed to enqueue translation cleanup retry', { err: enqueueError, entityType, recordId })
      getTelemetryRuntime()?.reportError(enqueueError, {
        module: 'translations',
        code: 'translations.cleanup_retry_enqueue_failed',
        attributes: { entityType },
      })
    }
  }
}
