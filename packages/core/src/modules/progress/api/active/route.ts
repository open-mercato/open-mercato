import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ProgressJob } from '../../data/entities'
<<<<<<< HEAD
=======
import { isProgressJobVisibleToViewer } from '../../lib/organizationScope'
import { createProgressJobMutationPolicy, resolveProgressCancellationScope, resolveProgressListViewer } from '../jobPermissions'
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
import {
  hasReadableProgressScope,
  resolveProgressRequestScope,
} from '../requestScope'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['progress.view'] },
}

export const metadata = routeMetadata

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ active: [], recentlyCompleted: [] }, { status: 401 })
  }

  const container = await createRequestContainer()
  const progressService = container.resolve('progressService') as import('../../lib/progressService').ProgressService
  const scope = await resolveProgressRequestScope(container, auth, req)
  if (!hasReadableProgressScope(scope)) {
    return NextResponse.json({ active: [], recentlyCompleted: [] })
  }

  const listViewer = await resolveProgressListViewer(container, auth, scope.tenantId, scope.filterIds)
  const ctx = {
    tenantId: scope.tenantId,
    organizationId: scope.selectedId,
    organizationIds: scope.filterIds,
    listViewer,
  }

  await progressService.markStaleJobsFailed(scope.tenantId, undefined, scope.selectedId, scope.filterIds)

  const [activeJobs, recentlyCompleted] = await Promise.all([
    progressService.getActiveJobs(ctx),
    progressService.getRecentlyCompletedJobs(ctx),
  ])

<<<<<<< HEAD
  return NextResponse.json({
    active: jobs.map(formatJob),
    recentlyCompleted: recentlyCompleted.map(formatJob),
  })
=======
  const jobs = activeJobs.filter((job) => isProgressJobVisibleToViewer(job, listViewer))
  const cancelScope = jobs.some((job) => job.cancellable) && hasWritableProgressScope(scope)
    ? await resolveProgressCancellationScope(container, auth, req)
    : null
  const canMutateJob = createProgressJobMutationPolicy(container, auth)
  const active = await Promise.all(jobs.map(async (job) => ({
    ...formatJob(job),
    canCancel: job.cancellable
      && cancelScope !== null
      && (cancelScope.filterIds === null
        || (job.organizationId != null && cancelScope.filterIds.includes(job.organizationId)))
      && await canMutateJob(job),
  })))

  return NextResponse.json({
    active,
    recentlyCompleted: recentlyCompleted.filter((job) => isProgressJobVisibleToViewer(job, listViewer)).map(formatJob),
  }, { headers: { 'Cache-Control': 'private, no-store' } })
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
}

function formatJob(job: ProgressJob) {
  return {
    id: job.id,
    jobType: job.jobType,
    name: job.name,
    description: job.description,
    status: job.status,
    progressPercent: job.progressPercent,
    processedCount: job.processedCount,
    totalCount: job.totalCount,
    etaSeconds: job.etaSeconds,
    cancellable: job.cancellable,
    meta: job.meta ?? null,
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    errorMessage: job.errorMessage,
  }
}

export const openApi = {
  GET: {
    summary: 'Get active progress jobs',
<<<<<<< HEAD
    description: 'Returns currently running jobs and recently completed jobs for the progress top bar.',
=======
    description: 'Returns the caller’s active and recently completed jobs, plus jobs in scopes they can manage. Each active job includes canCancel for the authenticated caller.',
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
    tags: ['Progress'],
    responses: {
      200: { description: 'Active and recently completed jobs' },
    },
  },
}
