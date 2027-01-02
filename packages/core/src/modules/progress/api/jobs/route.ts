import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { ProgressJob } from '../../data/entities'
import { createProgressJobSchema, listProgressJobsSchema } from '../../data/validators'
import {
  createProgressCrudOpenApi,
  createPagedListResponseSchema,
} from '../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildProgressOrganizationFilter } from '../../lib/organizationScope'
import { toClientProgressMeta } from '../../lib/progressService'
import {
  hasReadableProgressScope,
  hasWritableProgressScope,
  resolveProgressCreateScope,
  resolveProgressRequestScope,
} from '../requestScope'

const logger = createLogger('progress').child({ component: 'jobs' })
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

function hasDeniedOrEmptyAllowedScope(scope: { tenantId: string | null; allowedIds?: readonly string[] | null }): boolean {
  return scope.tenantId === null || (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
}

async function createInvalidOrganizationSelectionResponse(options: { clearCookie: boolean }): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  const headers = options.clearCookie
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  return NextResponse.json(
    {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    { status: 422, ...(headers ? { headers } : {}) },
  )
}

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['progress.view'] },
  POST: { requireAuth: true, requireFeatures: ['progress.create'] },
}

export const metadata = routeMetadata

const listQuerySchema = listProgressJobsSchema

type JobRow = {
  id: string
  jobType: string
  name: string
  description: string | null
  status: string
  progressPercent: number
  processedCount: number
  totalCount: number | null
  etaSeconds: number | null
  cancellable: boolean
  startedAt: string | null
  finishedAt: string | null
  errorMessage: string | null
  createdAt: string | null
  tenantId: string
  organizationId: string | null
}

const toRow = (job: ProgressJob): JobRow => ({
  id: String(job.id),
  jobType: String(job.jobType),
  name: String(job.name),
  description: job.description ?? null,
  status: job.status,
  progressPercent: job.progressPercent,
  processedCount: job.processedCount,
  totalCount: job.totalCount ?? null,
  etaSeconds: job.etaSeconds ?? null,
  cancellable: !!job.cancellable,
  startedAt: job.startedAt ? job.startedAt.toISOString() : null,
  finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  errorMessage: job.errorMessage ?? null,
  createdAt: job.createdAt ? job.createdAt.toISOString() : null,
  tenantId: String(job.tenantId),
  organizationId: job.organizationId ? String(job.organizationId) : null,
})

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    status: url.searchParams.get('status') ?? undefined,
    jobType: url.searchParams.get('jobType') ?? undefined,
    parentJobId: url.searchParams.get('parentJobId') ?? undefined,
    includeCompleted: url.searchParams.get('includeCompleted') ?? undefined,
    completedSince: url.searchParams.get('completedSince') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    search: url.searchParams.get('search') ?? undefined,
    sortField: url.searchParams.get('sortField') ?? undefined,
    sortDir: url.searchParams.get('sortDir') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const scope = await resolveProgressRequestScope(container, auth, req)
  const { status, jobType, parentJobId, includeCompleted, completedSince, page, pageSize, search, sortField, sortDir } = parsed.data

  if (hasDeniedOrEmptyAllowedScope(scope)) {
    return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 1 })
  }

  if (scope.selectionRejected === true) {
    return createInvalidOrganizationSelectionResponse({ clearCookie: true })
  }

  if (!hasReadableProgressScope(scope)) {
    return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 1 })
  }

  const filter: Record<string, unknown> = {
    tenantId: scope.tenantId,
    ...buildProgressOrganizationFilter({ organizationIds: scope.filterIds }),
  }

  if (status) {
    const statusValues = status.split(',')
    filter.status = statusValues.length > 1 ? { $in: statusValues as never } : status as never
  } else if (includeCompleted !== 'true') {
    filter.status = { $in: ['pending', 'running'] }
  }

  if (jobType) filter.jobType = jobType
  if (parentJobId) filter.parentJobId = parentJobId
  if (completedSince) filter.finishedAt = { $gte: new Date(completedSince) }

  if (search) {
    const escaped = escapeLikePattern(search)
    filter.$or = [
      { name: { $ilike: `%${escaped}%` } },
      { jobType: { $ilike: `%${escaped}%` } },
    ]
  }

  const fieldMap: Record<string, string> = {
    createdAt: 'createdAt',
    startedAt: 'startedAt',
    finishedAt: 'finishedAt',
  }
  const orderBy: Record<string, 'ASC' | 'DESC'> = {}
  if (sortField) {
    const mapped = fieldMap[sortField] || 'createdAt'
    orderBy[mapped] = sortDir === 'asc' ? 'ASC' : 'DESC'
  } else {
    orderBy.createdAt = 'DESC'
  }
  orderBy.id = sortField && sortDir === 'asc' ? 'ASC' : 'DESC'

  const [rows, total] = await em.findAndCount(ProgressJob, filter as FilterQuery<ProgressJob>, {
    orderBy,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  })
  const items = rows.map(toRow)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return NextResponse.json({ items, total, page, pageSize, totalPages })
}

export async function POST(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json()
    const parsed = createProgressJobSchema.safeParse(body)
    if (!parsed.success) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input'), details: parsed.error.flatten() }, { status: 400 })
    }

    const container = await createRequestContainer()
    const progressService = container.resolve('progressService') as import('../../lib/progressService').ProgressService
    const scope = await resolveProgressCreateScope(container, auth, req)
    if (hasDeniedOrEmptyAllowedScope(scope)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    if (scope.selectionRejected === true) {
      return createInvalidOrganizationSelectionResponse({ clearCookie: false })
    }
    const hasConcreteCreateTarget = scope.selectedId !== null || scope.filterIds === null
    const selectedIdOutsideAuthorizedScope = scope.selectedId !== null && (
      (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(scope.selectedId))
      || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(scope.selectedId))
    )
    if (!hasWritableProgressScope(scope) || !hasConcreteCreateTarget || selectedIdOutsideAuthorizedScope) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    // Internal meta belongs to the job's producer; a client cannot write it.
    const input = parsed.data.meta === undefined
      ? parsed.data
      : { ...parsed.data, meta: toClientProgressMeta(parsed.data.meta) ?? {} }
    const job = await progressService.createJob(input, {
      tenantId: scope.tenantId,
      organizationId: scope.selectedId ?? null,
      organizationIds: scope.filterIds,
      userId: auth.sub,
    })

    return NextResponse.json({ id: job.id }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    logger.error('Unhandled error creating progress job', { message, stack })
    return NextResponse.json(
      { error: 'Failed to create progress job.' },
      { status: 500 },
    )
  }
}

const jobListItemSchema = z.object({
  id: z.string().uuid(),
  jobType: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  progressPercent: z.number(),
  processedCount: z.number(),
  totalCount: z.number().nullable(),
  etaSeconds: z.number().nullable(),
  cancellable: z.boolean(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string().nullable(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
})

export const openApi = createProgressCrudOpenApi({
  resourceName: 'ProgressJob',
  pluralName: 'ProgressJobs',
  querySchema: listQuerySchema,
  listResponseSchema: createPagedListResponseSchema(jobListItemSchema),
  create: {
    schema: createProgressJobSchema,
    description: 'Creates a new progress job for tracking a long-running operation.',
  },
})
