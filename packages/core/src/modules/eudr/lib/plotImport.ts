import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { isQueuePublicationTimeoutError } from '@open-mercato/queue/publication'
import type { CommandBus, CommandLogMetadata } from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import type { ProgressService, ProgressServiceContext } from '../../progress/lib/progressService'
import { plotCreateSchema } from '../data/validators'
import { deriveImportedPlotId, importedPlotId, type PlotImportCommandContext } from './plotImportIdentity'
import { tryResolve } from './tryResolve'

const logger = createLogger('eudr').child({ component: 'plot-import' })

export const EUDR_PLOT_IMPORT_QUEUE = 'eudr-plot-import'
export const EUDR_PLOT_IMPORT_JOB_TYPE = 'eudr:plot-import'
export const EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE = 'eudr.plots.import'
export const EUDR_PLOT_IMPORT_SYNC_LIMIT = 25
export const EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL = 20
export const EUDR_PLOT_IMPORT_ENQUEUE_TIMEOUT_MS = 10_000
export const EUDR_PLOT_IMPORT_MAX_CHECKPOINTED_FAILURES = 500

export type PlotImportFailure = {
  index: number
  name: string
  errorKey: string
}

export type PlotImportResult = {
  created: number
  failed: PlotImportFailure[]
}

export type PlotImportScope = {
  tenantId: string
  organizationId: string
  userId?: string | null
}

export type PlotImportJobPayload = {
  progressJobId: string
  supplierEntityId: string
  defaultCountry?: string | null
  features: unknown[]
  scope: PlotImportScope
}

export type PlotImportCheckpoint = {
  lastCompletedIndex: number
  created: number
  failed: PlotImportFailure[]
}

type CommandCreateResult = {
  entityId?: string
  id?: string
}

type EnqueuePlotImportJobResult =
  | { ok: true }
  | { ok: false; outcomeUncertain: boolean; message: string }

const queues = new Map<string, Queue<Record<string, unknown>>>()

export function getEudrPlotImportQueue(queueName = EUDR_PLOT_IMPORT_QUEUE): Queue<Record<string, unknown>> {
  const existing = queues.get(queueName)
  if (existing) return existing

  const concurrency = Math.max(1, Number.parseInt(process.env.EUDR_QUEUE_CONCURRENCY ?? '3', 10) || 3)
  const created = createModuleQueue<Record<string, unknown>>(queueName, { concurrency })
  queues.set(queueName, created)
  return created
}

export function resolveEudrProgressService(
  container: { resolve: <R = unknown>(name: string) => R },
): ProgressService | undefined {
  return tryResolve<ProgressService>(container, 'progressService')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function featureProperties(feature: unknown): Record<string, unknown> {
  if (!isRecord(feature)) return {}
  const properties = feature.properties
  return isRecord(properties) ? properties : {}
}

export function featureGeometryType(feature: unknown): string | null {
  if (!isRecord(feature)) return null
  if (feature.type === 'Feature' && isRecord(feature.geometry) && typeof feature.geometry.type === 'string') {
    return feature.geometry.type
  }
  return typeof feature.type === 'string' ? feature.type : null
}

export function resolveFeatureName(properties: Record<string, unknown>, index: number): string {
  return optionalString(properties.name)
    ?? optionalString(properties.ProductionPlace)
    ?? `Plot ${index + 1}`
}

export function errorKeyFromError(error: unknown): string {
  if (isCrudHttpError(error)) {
    const bodyError = error.body?.error
    return typeof bodyError === 'string' && bodyError.length > 0 ? bodyError : 'eudr.errors.plot_import_failed'
  }
  if (error instanceof z.ZodError) {
    const firstMessage = error.issues[0]?.message
    return typeof firstMessage === 'string' && firstMessage.length > 0 ? firstMessage : 'eudr.errors.plot_import_failed'
  }
  return 'eudr.errors.plot_import_failed'
}

export async function loadSupplierDisplayName(
  queryEngine: QueryEngine | undefined,
  scope: { tenantId: string; organizationId: string },
  supplierEntityId: string,
): Promise<string | null> {
  if (!queryEngine) return null
  // Soft cross-module read (FK-id convention) via the query engine — no direct
  // customers entity import; degrades to null when the peer is absent so the
  // import still succeeds without a snapshot.
  try {
    const customersEntityId = (E as Record<string, Record<string, string>>).customers?.customer_entity
    if (!customersEntityId) return null
    const result = await queryEngine.query<Record<string, unknown>>(customersEntityId, {
      fields: ['id', 'display_name'],
      filters: { id: { $in: [supplierEntityId] } },
      page: { page: 1, pageSize: 1 },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const rawName = result.items[0]?.display_name ?? result.items[0]?.displayName
    return typeof rawName === 'string' && rawName.length ? rawName : null
  } catch {
    return null
  }
}

export function buildPlotCreateInput(args: {
  supplierEntityId: string
  defaultCountry?: string | null
  feature: unknown
  index: number
  supplierDisplayName: string | null
  scope: { tenantId: string; organizationId: string }
}) {
  const properties = featureProperties(args.feature)
  const name = resolveFeatureName(properties, args.index)
  const originCountry = optionalString(properties.ProducerCountry) ?? args.defaultCountry ?? null
  if (!originCountry) throw new CrudHttpError(400, { error: 'eudr.errors.importCountryMissing' })

  const area = optionalNumber(properties.Area)
  const parsed = plotCreateSchema.parse({
    supplierEntityId: args.supplierEntityId,
    name,
    originCountry,
    geometry: args.feature,
    producerName: optionalString(properties.ProducerName),
    areaHa: featureGeometryType(args.feature) === 'Point' && area !== null ? area : undefined,
    supplierSnapshot: args.supplierDisplayName ? { displayName: args.supplierDisplayName } : undefined,
  })

  return {
    ...parsed,
    tenantId: args.scope.tenantId,
    organizationId: args.scope.organizationId,
  }
}

export function buildPlotCreateMetadata(
  scope: { tenantId: string; organizationId: string },
  extraMetadata?: Partial<CommandLogMetadata>,
): CommandLogMetadata {
  return {
    ...extraMetadata,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    resourceKind: 'eudr.plot',
    context: {
      ...(extraMetadata?.context ?? {}),
      cacheAliases: ['eudr.plot'],
    },
  }
}

function parseFailure(value: unknown): PlotImportFailure | null {
  if (!isRecord(value)) return null
  if (typeof value.index !== 'number' || !Number.isInteger(value.index) || value.index < 0) return null
  if (typeof value.name !== 'string') return null
  if (typeof value.errorKey !== 'string' || value.errorKey.length === 0) return null
  return { index: value.index, name: value.name, errorKey: value.errorKey }
}

export function readPlotImportCheckpoint(meta: unknown): PlotImportCheckpoint {
  if (!isRecord(meta)) return { lastCompletedIndex: -1, created: 0, failed: [] }
  const rawIndex = meta.lastCompletedIndex
  const lastCompletedIndex = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= -1
    ? rawIndex
    : -1
  const rawSummary = isRecord(meta.checkpointSummary) ? meta.checkpointSummary : null
  const created = rawSummary && typeof rawSummary.created === 'number' && Number.isInteger(rawSummary.created) && rawSummary.created >= 0
    ? rawSummary.created
    : 0
  const rawFailed = rawSummary && Array.isArray(rawSummary.failed) ? rawSummary.failed : []
  const failed = rawFailed
    .map(parseFailure)
    .filter((item): item is PlotImportFailure => item !== null)
  return { lastCompletedIndex, created, failed }
}

export async function enqueuePlotImportJob(params: {
  payload: PlotImportJobPayload
  progressService: ProgressService
  progressContext: ProgressServiceContext
  failureMessage: string
  uncertainFailureMessage: string
  getQueue?: (name: string) => Pick<Queue<Record<string, unknown>>, 'enqueue'>
  timeoutMs?: number
}): Promise<EnqueuePlotImportJobResult> {
  const {
    payload,
    progressService,
    progressContext,
    failureMessage,
    uncertainFailureMessage,
    getQueue = getEudrPlotImportQueue,
    timeoutMs = EUDR_PLOT_IMPORT_ENQUEUE_TIMEOUT_MS,
  } = params

  try {
    await getQueue(EUDR_PLOT_IMPORT_QUEUE).enqueue(
      payload as unknown as Record<string, unknown>,
      { timeoutMs, jobType: EUDR_PLOT_IMPORT_JOB_TYPE },
    )
    return { ok: true }
  } catch (enqueueError) {
    const outcomeUncertain = isQueuePublicationTimeoutError(enqueueError)
    const message = outcomeUncertain ? uncertainFailureMessage : failureMessage
    const context = {
      queueName: EUDR_PLOT_IMPORT_QUEUE,
      progressJobId: payload.progressJobId,
      outcomeUncertain,
    }
    try {
      const failedJob = await progressService.failJob(
        payload.progressJobId,
        {
          errorMessage: message,
          nonRestartable: true,
          onlyFromPending: true,
          meta: { enqueueOutcome: outcomeUncertain ? 'uncertain' : 'failed' },
        },
        progressContext,
      )
      if (failedJob?.status === 'running' || failedJob?.status === 'completed') {
        logger.warn('EUDR plot import job already started before enqueue timeout could fence it; returning accepted', {
          ...context,
          status: failedJob.status,
          err: enqueueError,
        })
        return { ok: true }
      }
    } catch (failError) {
      logger.error('EUDR plot import job could not be queued', { ...context, err: enqueueError })
      getTelemetryRuntime()?.reportError(enqueueError, {
        module: 'eudr',
        code: outcomeUncertain ? 'eudr.plot_import_enqueue_timed_out' : 'eudr.plot_import_enqueue_failed',
        attributes: context,
      })
      logger.error('Could not fail orphaned EUDR plot import progress job', { ...context, err: failError })
      getTelemetryRuntime()?.reportError(failError, {
        module: 'eudr',
        code: 'eudr.plot_import_fail_job_failed',
        attributes: context,
      })
      return { ok: false, outcomeUncertain, message: failureMessage }
    }
    logger.error(
      outcomeUncertain
        ? 'EUDR plot import job enqueue timed out; outcome is uncertain and late delivery will be skipped'
        : 'EUDR plot import job could not be queued',
      { ...context, err: enqueueError },
    )
    getTelemetryRuntime()?.reportError(enqueueError, {
      module: 'eudr',
      code: outcomeUncertain ? 'eudr.plot_import_enqueue_timed_out' : 'eudr.plot_import_enqueue_failed',
      attributes: context,
    })
    return { ok: false, outcomeUncertain, message }
  }
}

export async function importPlotsWithProgress(params: {
  container: AwilixContainer
  payload: PlotImportJobPayload
}): Promise<PlotImportResult> {
  const { container, payload } = params
  const { progressJobId, supplierEntityId, defaultCountry, features, scope } = payload
  const progressService = resolveEudrProgressService(container)
  if (!progressService) {
    throw new Error('[internal] EUDR plot import requires the progress module, which is not enabled')
  }

  const commandBus = container.resolve('commandBus') as CommandBus
  const queryEngine = tryResolve<QueryEngine>(container, 'queryEngine')
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
  }

  const existingJob = await progressService.getJob(progressJobId, progressContext)
  const priorCheckpoint = readPlotImportCheckpoint(existingJob?.meta)
  const startIndex = priorCheckpoint.lastCompletedIndex + 1

  const startedJob = await progressService.startJob(progressJobId, progressContext)
  if (
    startedJob?.status === 'completed'
    || startedJob?.status === 'cancelled'
    || startedJob?.status === 'failed'
  ) {
    return {
      created: priorCheckpoint.created,
      failed: [...priorCheckpoint.failed],
    }
  }

  await progressService.updateProgress(
    progressJobId,
    {
      totalCount: features.length,
      processedCount: startIndex,
    },
    progressContext,
  )

  const supplierDisplayName = await loadSupplierDisplayName(
    queryEngine,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    supplierEntityId,
  )

  const trusted = buildTrustedCommandContext({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    actorType: 'system',
    reason: EUDR_PLOT_IMPORT_PROGRESS_JOB_TYPE,
  })
  const commandContext: PlotImportCommandContext = {
    container,
    ...trusted.ctx,
  }
  const commandMetadata = buildPlotCreateMetadata(
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    trusted.auditMetadata,
  )

  let created = priorCheckpoint.created
  const failed: PlotImportFailure[] = [...priorCheckpoint.failed]

  const buildSummary = (): PlotImportResult => ({ created, failed })

  const checkpoint = async (index: number) => {
    await progressService.updateProgress(
      progressJobId,
      {
        processedCount: index + 1,
        meta: {
          lastCompletedIndex: index,
          checkpointSummary: {
            created,
            failed: failed.slice(0, EUDR_PLOT_IMPORT_MAX_CHECKPOINTED_FAILURES),
          },
        },
      },
      progressContext,
    )
  }

  for (let index = startIndex; index < features.length; index += 1) {
    if ((index - startIndex) % EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL === 0) {
      const cancelled = await progressService.isCancellationRequested(
        progressJobId,
        scope.tenantId,
        scope.organizationId,
      )
      if (cancelled) {
        const partialSummary = buildSummary()
        await progressService.updateProgress(
          progressJobId,
          {
            processedCount: index,
            meta: {
              resultSummary: partialSummary,
              lastCompletedIndex: index - 1,
              checkpointSummary: {
                created,
                failed: failed.slice(0, EUDR_PLOT_IMPORT_MAX_CHECKPOINTED_FAILURES),
              },
            },
          },
          progressContext,
        )
        await progressService.markCancelled(progressJobId, progressContext)
        return partialSummary
      }
    }

    const feature = features[index]
    const name = resolveFeatureName(featureProperties(feature), index)
    try {
      const input = buildPlotCreateInput({
        supplierEntityId,
        defaultCountry,
        feature,
        index,
        supplierDisplayName,
        scope: { tenantId: scope.tenantId, organizationId: scope.organizationId },
      })
      const featureContext: PlotImportCommandContext = {
        ...commandContext,
        [importedPlotId]: deriveImportedPlotId(scope, progressJobId, index),
      }
      const { result } = await commandBus.execute<typeof input, CommandCreateResult>(
        'eudr.plots.create',
        {
          input,
          ctx: featureContext,
          metadata: commandMetadata,
        },
      )
      const createdId = result?.entityId ?? result?.id ?? null
      if (createdId) {
        created += 1
      } else {
        failed.push({ index, name, errorKey: 'eudr.errors.plot_import_failed' })
      }
    } catch (error) {
      failed.push({ index, name, errorKey: errorKeyFromError(error) })
    }

    await checkpoint(index)
  }

  const summary = buildSummary()
  await progressService.completeJob(progressJobId, { resultSummary: summary }, progressContext)
  return summary
}
