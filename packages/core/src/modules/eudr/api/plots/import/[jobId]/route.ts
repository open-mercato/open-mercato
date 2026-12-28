import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
  isRecord,
  resolveEudrProgressService,
} from '../../../../lib/plotImport'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['eudr.plots.manage'] },
}

const jobIdSchema = z.string().uuid()

function sanitizeJobMeta(meta: unknown): { resultSummary?: unknown; checkpointSummary?: unknown } | null {
  if (!isRecord(meta)) return null
  const sanitized: { resultSummary?: unknown; checkpointSummary?: unknown } = {}
  if ('resultSummary' in meta && meta.resultSummary !== undefined) {
    sanitized.resultSummary = meta.resultSummary
  }
  if ('checkpointSummary' in meta && meta.checkpointSummary !== undefined) {
    sanitized.checkpointSummary = meta.checkpointSummary
  }
  return Object.keys(sanitized).length > 0 ? sanitized : null
}

export async function GET(
  req: Request,
  context: { params: Promise<{ jobId: string }> | { jobId: string } },
) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    return Response.json({ error: translate('eudr.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  let organizationId: string | null
  try {
    organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  } catch (err) {
    if (isCrudHttpError(err)) {
      return Response.json(err.body, { status: err.status })
    }
    throw err
  }
  if (!organizationId) {
    return Response.json(
      { error: translate('eudr.errors.organization_required', 'Organization context is required') },
      { status: 400 },
    )
  }

  const params = await context.params
  const parsedId = jobIdSchema.safeParse(params?.jobId)
  if (!parsedId.success) {
    return Response.json({ error: translate('eudr.errors.plot_import_job_not_found', 'Not found') }, { status: 404 })
  }

  const progressService = resolveEudrProgressService(container)
  if (!progressService) {
    return Response.json(
      {
        error: translate(
          'eudr.errors.plot_import_progress_unavailable',
          'Background plot import is unavailable because the progress module is not enabled.',
        ),
      },
      { status: 503 },
    )
  }

  const job = await progressService.getJob(parsedId.data, {
    tenantId: auth.tenantId,
    organizationId,
    userId: auth.sub ?? null,
  })
  if (
    !job
    || job.jobType !== EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE
    || job.tenantId !== auth.tenantId
    || job.organizationId !== organizationId
  ) {
    return Response.json({ error: translate('eudr.errors.plot_import_job_not_found', 'Not found') }, { status: 404 })
  }

  return Response.json({
    id: job.id,
    status: job.status,
    processedCount: job.processedCount,
    totalCount: job.totalCount ?? null,
    resultSummary: job.resultSummary ?? null,
    meta: sanitizeJobMeta(job.meta),
    errorMessage: job.errorMessage ?? null,
  })
}

const jobStatusResponseSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
  processedCount: z.number(),
  totalCount: z.number().nullable(),
  resultSummary: z.unknown().nullable(),
  meta: z.object({
    resultSummary: z.unknown().optional(),
    checkpointSummary: z.unknown().optional(),
  }).nullable(),
  errorMessage: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'EUDR',
  summary: 'Get EUDR plot import job status',
  methods: {
    GET: {
      summary: 'Get plot import job status',
      responses: [
        { status: 200, description: 'Plot import job status', schema: jobStatusResponseSchema },
        { status: 400, description: 'Organization context required', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Job not found', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Progress module unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
