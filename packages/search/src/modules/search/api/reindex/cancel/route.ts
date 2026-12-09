import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import type { Queue } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { clearReindexLock } from '../../../lib/reindex-lock'
import { cancelReindexProgress } from '../../../lib/reindex-progress'
import { FULLTEXT_REINDEX_FEATURES, resolveReindexOrganizationScope } from '../../../lib/reindex-scope'
import { tryResolve } from '../../../lib/tryResolve'
import { reindexCancelOpenApi } from '../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: FULLTEXT_REINDEX_FEATURES },
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const tenantId = auth.tenantId
  const container = await createRequestContainer()
  try {
    const em = container.resolve<EntityManager>('em')
    const scope = await resolveReindexOrganizationScope(container, em, req, auth, tenantId)
    const forbidden = () => NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    if (!scope.ok) {
      return scope.status === 403 ? forbidden() : NextResponse.json({
        error: t('search.api.errors.serviceUnavailable', 'Search service unavailable'),
      }, { status: 503 })
    }
    const { organizationId, organizationIds } = scope
    if (organizationId === null && organizationIds !== null) return forbidden()

    const progressService = tryResolve<ProgressService>(container, 'progressService')
    const queue = tryResolve<Queue>(container, 'fulltextIndexQueue')
    let jobsRemoved = 0
    if (queue) {
      if (typeof queue.removeQueuedJobsByScope !== 'function') {
        return NextResponse.json({
          error: t('search.api.errors.scopedQueueCancelUnavailable', 'Scoped queue cancellation is not available.'),
        }, { status: 503 })
      }
      try {
        const result = await queue.removeQueuedJobsByScope({
          tenantId,
          organizationId,
          jobTypes: ['batch-index'],
        })
        jobsRemoved = result.removed
      } catch {
        return NextResponse.json({
          error: t('search.api.errors.scopedQueueCancelFailed', 'Failed to cancel queued reindex jobs.'),
        }, { status: 503 })
      }
    }

    await clearReindexLock(em.getKysely(), tenantId, 'fulltext', organizationId)
    await cancelReindexProgress({
      em, progressService, type: 'fulltext', tenantId, organizationId, userId: auth.sub,
    })

    await recordIndexerLog(
      { em },
      {
        source: 'fulltext',
        handler: 'api:search.reindex.cancel',
        message: `Cancelled fulltext reindex operation (${jobsRemoved} jobs removed)`,
        tenantId,
        organizationId,
        details: { jobsRemoved },
      },
    )

    return NextResponse.json({ ok: true, jobsRemoved })
  } finally {
    await container.dispose?.()
  }
}

export const openApi = reindexCancelOpenApi
