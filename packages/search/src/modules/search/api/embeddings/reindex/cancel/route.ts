import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { Queue } from '@open-mercato/queue'

import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { clearReindexLock } from '../../../../lib/reindex-lock'
import { cancelReindexProgress } from '../../../../lib/reindex-progress'
import { tryResolve } from '../../../../lib/tryResolve'
import { resolveReindexOrganizationScope } from '../../../../lib/reindex-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { embeddingsReindexCancelOpenApi } from '../../../openapi'

async function disposeContainer(container: unknown): Promise<void> {
  try {
    const disposable = container as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  } catch {
    // Ignore disposal errors
  }
}

const EMBEDDINGS_REINDEX_FEATURES = ['search.embeddings.manage']

export const metadata = {
  POST: { requireAuth: true, requireFeatures: EMBEDDINGS_REINDEX_FEATURES },
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
  let authorizedOrganizationId: string | null
  try {
    authorizedOrganizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
  } catch (error) {
    await disposeContainer(container)
    if (isCrudHttpError(error)) {
      return NextResponse.json(
        error.body,
        { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
      )
    }
    throw error
  }

  const em = container.resolve('em') as EntityManager
  const reindexScope = await resolveReindexOrganizationScope(container, em, req, auth, auth.tenantId, EMBEDDINGS_REINDEX_FEATURES)
    .catch(async (error: unknown) => {
      await disposeContainer(container)
      throw error
    })
  if (!reindexScope.ok || (reindexScope.organizationIds !== null && reindexScope.organizationId === null)) {
    await disposeContainer(container)
    return reindexScope.ok || reindexScope.status === 403
      ? NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
      : NextResponse.json({ error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') }, { status: 503 })
  }
  const organizationId = isSuperAdminAuth(auth) ? authorizedOrganizationId : reindexScope.organizationId
  if (!organizationId && !isSuperAdminAuth(auth)) {
    await disposeContainer(container)
    return organizationScopeRequiredResponse()
  }
  const progressService = tryResolve<ProgressService>(container, 'progressService')
  const db = (em as unknown as { getKysely: () => Kysely<any> }).getKysely()

  let queue: Queue | undefined
  try {
    queue = container.resolve<Queue>('vectorIndexQueue')
  } catch {
    // Queue not available - just clear the lock
  }

  let jobsRemoved = 0
  if (queue) {
    if (typeof queue.removeQueuedJobsByScope !== 'function') {
      await disposeContainer(container)
      return NextResponse.json({
        error: t('search.api.errors.scopedQueueCancelUnavailable', 'Scoped queue cancellation is not available.'),
      }, { status: 503 })
    }

    try {
      const scope = organizationId
        ? { tenantId: auth.tenantId, organizationId, jobTypes: ['batch-index'] }
        : { tenantId: auth.tenantId, jobTypes: ['batch-index'] }
      const result = await queue.removeQueuedJobsByScope(scope)
      jobsRemoved = result.removed
    } catch {
      await disposeContainer(container)
      return NextResponse.json({
        error: t('search.api.errors.scopedQueueCancelFailed', 'Failed to cancel queued reindex jobs.'),
      }, { status: 503 })
    }
  }

  await clearReindexLock(db, auth.tenantId, 'vector', organizationId)
  await cancelReindexProgress({
    em,
    progressService,
    type: 'vector',
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.isApiKey ? auth.userId ?? null : auth.sub,
  })

  // Log the cancellation
  try {
    const em = container.resolve('em')
    await recordIndexerLog(
      { em },
      {
        source: 'vector',
        handler: 'api:search.embeddings.reindex.cancel',
        message: `Cancelled vector reindex operation (${jobsRemoved} jobs removed)`,
        tenantId: auth.tenantId,
        organizationId,
        details: { jobsRemoved },
      },
    )
  } catch {
    // Logging failure should not fail the cancel operation
  }

  await disposeContainer(container)

  return NextResponse.json({
    ok: true,
    jobsRemoved,
  })
}

export const openApi = embeddingsReindexCancelOpenApi
