import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { updateProgressSchema } from '../../../data/validators'
import { toClientProgressMeta, type ProgressService } from '../../../lib/progressService'
import { createProgressJobMutationPolicy, progressCancelFeatures } from '../../jobPermissions'
import {
  hasReadableProgressScope,
  hasWritableProgressScope,
  resolveProgressRequestScope,
} from '../../requestScope'

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['progress.view'] },
  PUT: { requireAuth: true, requireFeatures: ['progress.update'] },
  DELETE: { requireAuth: true, requireFeatures: progressCancelFeatures },
}

export const metadata = routeMetadata

const jobIdSchema = z.guid()

function cannotCancelJobResponse() {
  return NextResponse.json({ error: 'Cannot cancel this job' }, { status: 400 })
}

export async function GET(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const scope = await resolveProgressRequestScope(container, auth, req)
  if (!hasReadableProgressScope(scope) || !jobIdSchema.safeParse(params.id).success) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const progressService = container.resolve('progressService') as ProgressService
  const job = await progressService.getJob(params.id, {
    tenantId: scope.tenantId,
    organizationId: scope.selectedId,
    organizationIds: scope.filterIds,
    userId: auth.sub,
  })

  if (!job) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  return NextResponse.json({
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
    meta: toClientProgressMeta(job.meta),
    resultSummary: job.resultSummary,
    errorMessage: job.errorMessage,
    startedByUserId: job.startedByUserId,
    startedAt: job.startedAt?.toISOString() ?? null,
    heartbeatAt: job.heartbeatAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    parentJobId: job.parentJobId,
    partitionIndex: job.partitionIndex,
    partitionCount: job.partitionCount,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    tenantId: job.tenantId,
    organizationId: job.organizationId,
  })
}

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json()
  const parsed = updateProgressSchema.safeParse(body)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('errors.invalid_input', 'Invalid input'), details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const scope = await resolveProgressRequestScope(container, auth, req)
  if (!hasWritableProgressScope(scope)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const progressService = container.resolve('progressService') as ProgressService
  const progressContext = {
    tenantId: scope.tenantId,
    organizationId: scope.selectedId,
    organizationIds: scope.filterIds,
    userId: auth.sub,
  }
  const existing = jobIdSchema.safeParse(params.id).success
    ? await progressService.getJob(params.id, progressContext)
    : null
  const canMutateJob = createProgressJobMutationPolicy(container, auth)
  if (!existing || !(await canMutateJob(existing))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  // Internal meta belongs to the job's producer; a client cannot write it.
  const input = parsed.data.meta === undefined
    ? parsed.data
    : { ...parsed.data, meta: toClientProgressMeta(parsed.data.meta) ?? {} }
  const job = await progressService.updateProgress(params.id, input, progressContext)

  return NextResponse.json({ ok: true, progressPercent: job.progressPercent })
}

export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const progressService = container.resolve('progressService') as ProgressService
  const scope = await resolveProgressRequestScope(container, auth, req)
  if (!hasWritableProgressScope(scope)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const progressContext = {
    tenantId: scope.tenantId,
    organizationId: scope.selectedId,
    organizationIds: scope.filterIds,
    userId: auth.sub,
  }
  try {
    const existing = await progressService.getJob(params.id, progressContext)
    const canMutateJob = createProgressJobMutationPolicy(container, auth)
    if (!existing || !(await canMutateJob(existing))) {
      return cannotCancelJobResponse()
    }
    await progressService.cancelJob(params.id, progressContext)
    return NextResponse.json({ ok: true })
  } catch {
    return cannotCancelJobResponse()
  }
}

export const openApi = {
  GET: {
    summary: 'Get progress job details',
    description: 'Returns full details of a specific progress job by ID.',
    tags: ['Progress'],
    responses: {
      200: { description: 'Progress job details' },
      404: { description: 'Job not found' },
    },
  },
  PUT: {
    summary: 'Update progress job',
    description: 'Updates progress metrics and heartbeat for a running job. Callers can update jobs they started; updating another user\'s job requires progress.manage.',
    tags: ['Progress'],
    responses: {
      200: { description: 'Progress updated' },
      400: { description: 'Invalid input' },
      404: { description: 'Job not found' },
    },
  },
  DELETE: {
    summary: 'Cancel progress job',
    description: 'Requests cancellation of a running or pending job. Callers can cancel jobs they started; cancelling another user\'s job requires progress.manage.',
    tags: ['Progress'],
    responses: {
      200: { description: 'Cancellation requested' },
      400: { description: 'Cannot cancel this job' },
    },
  },
}
