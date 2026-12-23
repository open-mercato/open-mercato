import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { ProgressService } from '../../progress/lib/progressService'
import { tryResolve } from './tryResolve'

const logger = createLogger('catalog')

type ServiceResolver = { resolve: <R = unknown>(name: string) => R }

export const CATALOG_BULK_PROGRESS_UNAVAILABLE_STATUS = 503

export function resolveCatalogProgressService(container: ServiceResolver): ProgressService | undefined {
  return tryResolve<ProgressService>(container, 'progressService')
}

export function requireCatalogProgressService(container: ServiceResolver, operation: string): ProgressService {
  const progressService = resolveCatalogProgressService(container)
  if (!progressService) {
    throw new Error(`[internal] Catalog ${operation} requires the progress module, which is not enabled`)
  }
  return progressService
}

export async function resolveCatalogProgressUnavailableMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'catalog.bulk.errors.progressUnavailable',
    'Bulk operations are unavailable because the progress module is not enabled.',
  )
}

export function skipJobWithoutProgress(
  container: ServiceResolver,
  details: { worker?: string; progressJobId: string },
): boolean {
  if (resolveCatalogProgressService(container)) return false
  logger.warn('catalog bulk job acknowledged without running: the progress module is not enabled', details)
  return true
}
