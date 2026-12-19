import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAllMutationGuardInstances } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import {
  bridgeLegacyGuard,
  runMutationGuards,
  type MutationGuard,
  type MutationGuardInput,
} from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { collectFeatures } from '../../../lib/geometry'
import {
  EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
  EUDR_PLOT_IMPORT_SYNC_LIMIT,
  buildPlotCreateInput,
  buildPlotCreateMetadata,
  enqueuePlotImportJob,
  errorKeyFromError,
  featureProperties,
  loadSupplierDisplayName,
  resolveEudrProgressService,
  resolveFeatureName,
  type PlotImportFailure,
} from '../../../lib/plotImport'

const logger = createLogger('eudr').child({ component: 'api/plots/import' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['eudr.plots.manage'] },
}

const importSchema = z.object({
  supplierEntityId: z.string().uuid(),
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).transform((value) => value.toUpperCase()).optional(),
  featureCollection: z.unknown(),
  async: z.boolean().optional(),
})

type RequestContext = { ctx: CommandRuntimeContext; organizationId: string; tenantId: string }
type CommandCreateResult = { entityId?: string; id?: string }

function resolveUserFeatures(auth: unknown): string[] {
  const features = (auth as { features?: unknown })?.features
  if (!Array.isArray(features)) return []
  return features.filter((value): value is string => typeof value === 'string')
}

async function runGuards(
  ctx: CommandRuntimeContext,
  input: MutationGuardInput,
): Promise<{
  ok: boolean
  errorBody?: Record<string, unknown>
  errorStatus?: number
  modifiedPayload?: Record<string, unknown>
  afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>
}> {
  const legacyGuard = bridgeLegacyGuard(ctx.container)
  const guards = [...getAllMutationGuardInstances(), ...(legacyGuard ? [legacyGuard] : [])]
  return runMutationGuards(guards, input, {
    userFeatures: resolveUserFeatures(ctx.auth),
  })
}

async function runGuardAfterSuccessCallbacks(
  callbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>,
  input: {
    tenantId: string
    organizationId: string
    userId: string
    resourceKind: string
    resourceId: string
    operation: 'create'
    requestMethod: string
    requestHeaders: Headers
  },
): Promise<void> {
  for (const callback of callbacks) {
    if (!callback.guard.afterSuccess) continue
    try {
      await callback.guard.afterSuccess({
        ...input,
        metadata: callback.metadata ?? null,
      })
    } catch (err) {
      logger.warn('Mutation guard afterSuccess callback failed', { err })
    }
  }
}

async function resolveRequestContext(req: Request): Promise<RequestContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()

  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('eudr.errors.unauthorized', 'Unauthorized') })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: translate('eudr.errors.organization_required', 'Organization context is required'),
    })
  }

  return {
    tenantId: auth.tenantId,
    organizationId,
    ctx: {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId: organizationId,
      organizationIds: scope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
      request: req,
    },
  }
}

export async function POST(req: Request) {
  try {
    const requestContext = await resolveRequestContext(req)
    const { translate } = await resolveTranslations()
    const payload = await req.json().catch(() => ({}))
    const input = importSchema.parse(payload)

    const featureResult = collectFeatures(input.featureCollection)
    if (!featureResult.ok) {
      return Response.json({ errorKey: featureResult.errorKey }, { status: 400 })
    }

    const features = featureResult.features
    if (input.async === false && features.length > EUDR_PLOT_IMPORT_SYNC_LIMIT) {
      return Response.json(
        {
          error: translate(
            'eudr.errors.plot_import_async_required',
            'Collections with more than {limit} features must be imported as a background job.',
            { limit: EUDR_PLOT_IMPORT_SYNC_LIMIT },
          ),
        },
        { status: 400 },
      )
    }

    if (features.length === 0) {
      return Response.json({ created: 0, failed: [] })
    }

    const shouldRunAsync = input.async === true || features.length > EUDR_PLOT_IMPORT_SYNC_LIMIT
    const progressService = shouldRunAsync ? resolveEudrProgressService(requestContext.ctx.container) : undefined
    if (shouldRunAsync && !progressService) {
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

    const guardResult = await runGuards(requestContext.ctx, {
      tenantId: requestContext.tenantId,
      organizationId: requestContext.organizationId,
      userId: requestContext.ctx.auth?.sub ?? '',
      resourceKind: 'eudr.plot',
      resourceId: null,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: {
        supplierEntityId: input.supplierEntityId,
        defaultCountry: input.defaultCountry ?? null,
        ...(shouldRunAsync ? { bulk: true, itemCount: features.length } : {}),
      },
    })
    if (!guardResult.ok) {
      return Response.json(
        guardResult.errorBody ?? { error: translate('eudr.errors.operation_blocked', 'Operation blocked by guard') },
        { status: guardResult.errorStatus ?? 422 },
      )
    }

    const guardPatch = guardResult.modifiedPayload ?? null
    const effectiveSupplierEntityId = typeof guardPatch?.supplierEntityId === 'string' && guardPatch.supplierEntityId.length
      ? guardPatch.supplierEntityId
      : input.supplierEntityId
    const effectiveDefaultCountry = typeof guardPatch?.defaultCountry === 'string' && guardPatch.defaultCountry.length
      ? guardPatch.defaultCountry
      : input.defaultCountry

    if (shouldRunAsync && progressService) {
      // Async imports guard the batch envelope up front, matching catalog bulk-create:
      // per-record `afterSuccess` callbacks cannot run before the worker creates plots
      // (subscribe to `eudr.plot.created` for post-create hooks on background imports).
      const progressContext = {
        tenantId: requestContext.tenantId,
        organizationId: requestContext.organizationId,
        userId: requestContext.ctx.auth?.sub ?? null,
      }
      const progressJob = await progressService.createJob(
        {
          jobType: EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
          name: translate('eudr.plots.import.jobName', 'Import plots'),
          description: translate(
            'eudr.plots.import.jobDescription',
            '{count} plots queued for import',
            { count: features.length },
          ),
          totalCount: features.length,
          cancellable: true,
          meta: {
            source: EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
            lastCompletedIndex: -1,
          },
        },
        progressContext,
      )

      const enqueueResult = await enqueuePlotImportJob({
        payload: {
          progressJobId: progressJob.id,
          supplierEntityId: effectiveSupplierEntityId,
          defaultCountry: effectiveDefaultCountry ?? null,
          features,
          scope: progressContext,
        },
        progressService,
        progressContext,
        failureMessage: translate(
          'eudr.plots.import.enqueueFailed',
          'Could not queue the plot import job. Please try again.',
        ),
        uncertainFailureMessage: translate(
          'eudr.plots.import.enqueueOutcomeUncertain',
          'Could not confirm the plot import job was queued in time. It will not run — please try again.',
        ),
      })
      if (!enqueueResult.ok) {
        return Response.json(
          {
            ok: false,
            progressJobId: progressJob.id,
            error: enqueueResult.message,
            message: enqueueResult.message,
          },
          { status: 500 },
        )
      }

      return Response.json(
        {
          ok: true,
          progressJobId: progressJob.id,
          message: translate('eudr.plots.import.queued', 'Plot import started in the background.'),
        },
        { status: 202 },
      )
    }

    const commandBus = requestContext.ctx.container.resolve('commandBus') as CommandBus
    const failed: PlotImportFailure[] = []
    const createdIds: string[] = []
    const importScope = { tenantId: requestContext.tenantId, organizationId: requestContext.organizationId }
    const supplierDisplayName = await loadSupplierDisplayName(
      requestContext.ctx.container.resolve('queryEngine') as QueryEngine,
      importScope,
      effectiveSupplierEntityId,
    )
    const commandMetadata = buildPlotCreateMetadata(importScope)

    for (const [index, feature] of features.entries()) {
      const name = resolveFeatureName(featureProperties(feature), index)
      try {
        const commandInput = buildPlotCreateInput({
          supplierEntityId: effectiveSupplierEntityId,
          defaultCountry: effectiveDefaultCountry,
          feature,
          index,
          supplierDisplayName,
          scope: importScope,
        })
        const { result } = await commandBus.execute<typeof commandInput, CommandCreateResult>(
          'eudr.plots.create',
          {
            input: commandInput,
            ctx: requestContext.ctx,
            metadata: commandMetadata,
          },
        )
        const createdId = result?.entityId ?? result?.id ?? null
        if (createdId) createdIds.push(createdId)
      } catch (error) {
        failed.push({ index, name, errorKey: errorKeyFromError(error) })
      }
    }

    if (guardResult.afterSuccessCallbacks.length) {
      for (const id of createdIds) {
        await runGuardAfterSuccessCallbacks(guardResult.afterSuccessCallbacks, {
          tenantId: requestContext.tenantId,
          organizationId: requestContext.organizationId,
          userId: requestContext.ctx.auth?.sub ?? '',
          resourceKind: 'eudr.plot',
          resourceId: id,
          operation: 'create',
          requestMethod: req.method,
          requestHeaders: req.headers,
        })
      }
    }

    return Response.json({ created: createdIds.length, failed })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
    // No command-interceptor mapping here (issue #5097): on the synchronous path
    // (small collections without `async: true`), every `commandBus.execute` runs
    // inside the per-item loop above whose catch records the failure in `failed[]`
    // and continues, so an interceptor rejection can never reach this handler.
    // Larger or `async: true` imports enqueue the `eudr-plot-import` worker, which
    // records per-item failures the same way. The route remains listed in
    // `ROUTES_WITH_BATCH_ITEM_ERROR_HANDLING` in
    // `packages/core/src/__tests__/command-interceptor-http-coverage.test.ts`.
    const { translate } = await resolveTranslations()
    if (error instanceof z.ZodError) {
      return Response.json(
        { error: translate('eudr.errors.plot_import_failed', 'Failed to import plots') },
        { status: 400 },
      )
    }
    logger.error('Plot import failed', { err: error })
    return Response.json(
      { error: translate('eudr.errors.plot_import_failed', 'Failed to import plots') },
      { status: 500 },
    )
  }
}

const importResponseSchema = z.object({
  created: z.number(),
  failed: z.array(z.object({
    index: z.number(),
    name: z.string(),
    errorKey: z.string(),
  })),
})

const importQueuedResponseSchema = z.object({
  ok: z.boolean(),
  progressJobId: z.string().uuid(),
  message: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'EUDR',
  summary: 'Import EUDR plots from GeoJSON',
  methods: {
    POST: {
      summary: 'Import plots',
      requestBody: {
        contentType: 'application/json',
        schema: importSchema,
      },
      responses: [
        { status: 200, description: 'Synchronous import result (small collections without async=true)', schema: importResponseSchema },
        { status: 202, description: 'Background import job accepted', schema: importQueuedResponseSchema },
        { status: 400, description: 'Invalid import payload', schema: z.object({ error: z.string().optional(), errorKey: z.string().optional() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 422, description: 'Operation blocked by mutation guard', schema: z.object({ error: z.string().optional() }).passthrough() },
        { status: 500, description: 'Plot import failed or could not be queued', schema: z.object({ error: z.string(), ok: z.boolean().optional(), progressJobId: z.string().uuid().optional(), message: z.string().optional() }) },
        { status: 503, description: 'Progress module unavailable for background import', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
