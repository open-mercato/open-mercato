import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { Queue } from '@open-mercato/queue'

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { clearReindexLock, getActiveReindexLock, isManagedReindex, withReindexTransaction } from '../../../../lib/reindex-lock'
import { cancelReindexProgress, findActiveReindexProgressJob } from '../../../../lib/reindex-progress'
import { tryResolve } from '../../../../lib/tryResolve'
import { resolveVectorReindexScope } from '../../../../lib/vector-reindex-scope'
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

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['search.embeddings.manage'] },
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
<<<<<<< HEAD
  if (!auth?.tenantId) {
=======
  if (!auth?.tenantId || !auth.sub) {
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
<<<<<<< HEAD
  const em = container.resolve('em') as EntityManager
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
=======
  const tenantId = auth.tenantId
  try {
    const em = container.resolve('em') as EntityManager
    const scope = await resolveVectorReindexScope([container, em, req, auth, tenantId, metadata.POST.requireFeatures], t)
    if (scope instanceof Response) return scope
    const { organizationId } = scope
    const progressService = tryResolve<ProgressService>(container, 'progressService')
    const queue = tryResolve<Queue>(container, 'vectorIndexQueue')
    if (queue && typeof queue.removeQueuedJobsByScope !== 'function') {
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      return NextResponse.json({
        error: t('search.api.errors.scopedQueueCancelUnavailable', 'Scoped queue cancellation is not available.'),
      }, { status: 503 })
    }
<<<<<<< HEAD

    try {
      const scope = typeof auth.orgId === 'string'
        ? { tenantId: auth.tenantId, organizationId: auth.orgId, jobTypes: ['batch-index'] }
        : { tenantId: auth.tenantId, jobTypes: ['batch-index'] }
      const result = await queue.removeQueuedJobsByScope(scope)
      jobsRemoved = result.removed
    } catch {
      await disposeContainer(container)
=======
    const expected = await getActiveReindexLock(em.getKysely(), tenantId, 'vector', organizationId)
    const jobsRemoved = await withReindexTransaction(em, tenantId, 'vector', async (transaction) => {
      const db = transaction.getKysely()
      const generation = await getActiveReindexLock(db, tenantId, 'vector', organizationId, { forUpdate: true })
      if (generation !== expected) return 0
      const progress = progressService
        ? await findActiveReindexProgressJob(transaction, 'vector', tenantId, organizationId,
          generation && isManagedReindex(generation) ? generation : undefined)
        : null
      let removed = 0
      if (queue?.removeQueuedJobsByScope) {
        try {
          const result = await queue.removeQueuedJobsByScope({ tenantId, organizationId, jobTypes: ['batch-index'] })
          removed = result.removed
        } catch {
          return null
        }
      }
      await cancelReindexProgress({
        em: transaction, progressService, type: 'vector', tenantId, organizationId, userId: auth.sub ?? null,
        progressJobId: progress?.id ?? null,
      })
      if (generation) await clearReindexLock(db, tenantId, 'vector', organizationId, generation)
      return removed
    })
    if (jobsRemoved === null) {
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      return NextResponse.json({
        error: t('search.api.errors.scopedQueueCancelFailed', 'Failed to cancel queued reindex jobs.'),
      }, { status: 503 })
    }

<<<<<<< HEAD
  await clearReindexLock(db, auth.tenantId, 'vector', auth.orgId ?? null)
  await cancelReindexProgress({
    em,
    progressService,
    type: 'vector',
    tenantId: auth.tenantId,
    organizationId: auth.orgId ?? null,
    userId: auth.sub ?? null,
  })

  // Log the cancellation
  try {
    const em = container.resolve('em')
=======
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
    await recordIndexerLog(
      { em },
      {
        source: 'vector',
        handler: 'api:search.embeddings.reindex.cancel',
        message: `Cancelled vector reindex operation (${jobsRemoved} jobs removed)`,
<<<<<<< HEAD
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
=======
        tenantId,
        organizationId,
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
        details: { jobsRemoved },
      },
    ).catch(() => undefined)

    return NextResponse.json({ ok: true, jobsRemoved })
  } finally {
    await disposeContainer(container)
  }
}

export const openApi = embeddingsReindexCancelOpenApi
