import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
  isRecord,
  resolveEudrProgressService,
} from '../../../../lib/plotImport'

const logger = createLogger('eudr').child({ component: 'api/plots/import/status' })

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

function resolveSafeJobErrorMessage(
  job: { status: string; errorMessage?: string | null; meta?: unknown },
  translate: (key: string, fallback?: string) => string,
): string | null {
  if (job.status !== 'failed' && !job.errorMessage) return null
  const enqueueOutcome = isRecord(job.meta) ? job.meta.enqueueOutcome : null
  if (enqueueOutcome === 'uncertain') {
    return translate(
      'eudr.plots.import.enqueueOutcomeUncertain',
      'Could not confirm the plot import job was queued in time. It will not run — please try again.',
    )
  }
  if (enqueueOutcome === 'failed') {
    return translate(
      'eudr.plots.import.enqueueFailed',
      'Could not queue the plot import job. Please try again.',
    )
  }
  return translate('eudr.plots.import.error', 'Failed to import plots.')
}

export async function GET(
  req: Request,
  context: { params: Promise<{ jobId: string }> | { jobId: string } },
) {
  let translate: (key: string, fallback?: string) => string = (_key, fallback) => fallback ?? _key
  try {
    const translations = await resolveTranslations()
    translate = translations.translate
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) {
      return Response.json({ error: translate('eudr.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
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
      errorMessage: resolveSafeJobErrorMessage(job, translate),
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return await crudHttpErrorResponse(error)
    }
    logger.error('Failed to load EUDR plot import job status', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'eudr',
        code: 'eudr.plot_import_status_failed',
      })
    } catch (telemetryError) {
      logger.warn('Failed to report EUDR plot import status error to telemetry', { err: telemetryError })
    }
    return Response.json(
      { error: translate('eudr.plots.import.error', 'Failed to import plots.') },
      { status: 500 },
    )
  }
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
        { status: 500, description: 'Failed to load plot import job status', schema: z.object({ error: z.string() }) },
        { status: 503, description: 'Progress module unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
