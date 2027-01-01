<<<<<<< HEAD
=======
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
>>>>>>> c559901d92 (fix(integrations): preserve customer identity, payments and prices on import retries (#14513) (#14514))
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type {
  NormalizedPhoneCall,
  NormalizedPhoneCallBatch,
  PhoneCallBatchAnomaly,
} from '@open-mercato/shared/modules/phone_calls/types'
import type { PhoneCallProviderAdapter } from '@open-mercato/shared/modules/phone_calls/provider'
import {
  HEARTBEAT_INTERVAL_MS,
  type ProgressService,
  type ProgressServiceContext,
} from '@open-mercato/core/modules/progress/lib/progressService'
import {
  PHONE_CALLS_CALL_INGEST_COMMAND_ID,
  type IngestPhoneCallResult,
} from '@open-mercato/core/modules/phone_calls/commands/calls'
import { emitPhoneCallsEvent } from '@open-mercato/core/modules/phone_calls/events'
import { TILLIO_INTEGRATION_ID, TILLIO_PROVIDER_KEY } from '../integration'
import { tillioAdapter } from './adapter'
import { TillioApiError } from './errors'
import {
  classifyTillioError,
  readTillioIntegrationState,
  resolveEnvironment,
  type TillioResolvedEnvironment,
} from './operators'
import {
  readOperatorsBlob,
  type TillioCredentialsService,
  type TillioOperatorRecord,
} from './operators-store'
import { evaluatePullReadiness, PULL_BLOCKER_MESSAGES, type PullReadiness } from './pull-readiness'
import { zonedDayEnd, zonedDayStart } from './tz'

const logger = createLogger('tillio').child({ component: 'pull-job' })

export const TILLIO_PULL_JOB_TYPE = 'tillio.calls.pull'

// Only trips when the provider keeps advertising further pages, which would spin forever.
const MAX_BATCHES = 200

export type TillioPullScope = {
  tenantId: string
  organizationId: string
  userId?: string | null
}

// No operator token and no API key in the payload: the worker resolves credentials on every
// attempt, so a job replayed after a rotation uses the current ones instead of stale copies.
export type TillioPullJobPayload = {
  progressJobId: string
  scope: TillioPullScope
  from: string
  to: string
  cursor?: string | null
  limit?: number | null
}

export type TillioPullSummary = {
  fetched: number
  created: number
  updated: number
  failed: number
  batches: number
  cancelled: boolean
  /** True when the sweep stopped before the range was exhausted. */
  truncated: boolean
  /** Where a follow-up pull should pick up. Null unless `truncated`. */
  resumeCursor: string | null
}

export type TillioPullContext = {
  readiness: PullReadiness
  environment: TillioResolvedEnvironment | null
  operator: TillioOperatorRecord | null
}

type IngestDeps = {
  commandBus: CommandBus
  commandContext: CommandRuntimeContext
  scope: IntegrationScope
}

type BatchCounts = Pick<TillioPullSummary, 'created' | 'updated' | 'failed'>

export async function resolvePullContext(
  credentialsService: TillioCredentialsService,
  em: EntityManager,
  scope: IntegrationScope,
): Promise<TillioPullContext> {
  const environment = await resolveEnvironment(credentialsService, scope)
  const integrationState = await readTillioIntegrationState(em, scope)
  const blob = await readOperatorsBlob(credentialsService, scope)
  const operator =
    blob.operators.find((entry) => entry.id === blob.defaultOperatorId) ?? blob.operators[0] ?? null

  return {
    readiness: evaluatePullReadiness({
      environment,
      integrationEnabled: integrationState.enabled,
      environmentHealthy: integrationState.healthy,
      operator,
    }),
    environment,
    operator,
  }
}

function buildIngestInput(call: NormalizedPhoneCall, scope: IntegrationScope): Record<string, unknown> {
  return {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    providerKey: TILLIO_PROVIDER_KEY,
    integrationId: TILLIO_INTEGRATION_ID,
    externalCallId: call.externalCallId,
    externalConversationId: call.externalConversationId ?? null,
    direction: call.direction,
    status: call.status,
    participants: call.participants,
    recording: call.recording ?? null,
    startedAt: call.startedAt ?? null,
    answeredAt: call.answeredAt ?? null,
    endedAt: call.endedAt ?? null,
    durationSeconds: call.durationSeconds ?? null,
    providerFacts: call.providerFacts,
    rawPayload: call.rawPayload,
  }
}

// The initiating user travels in the job payload, so ingest writes carry an actor instead of
// landing in the audit trail unattributed. The id was resolved from the session that queued
// the pull, never from request input.
function buildCommandContext(
  container: AwilixContainer,
  scope: IntegrationScope,
  userId: string | null,
): CommandRuntimeContext {
  return {
    container,
    auth: userId
      ? { sub: userId, tenantId: scope.tenantId, orgId: scope.organizationId, isSuperAdmin: false }
      : null,
    organizationScope: {
      selectedId: scope.organizationId,
      filterIds: [scope.organizationId],
      allowedIds: [scope.organizationId],
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

async function ingestBatch(calls: NormalizedPhoneCall[], deps: IngestDeps): Promise<BatchCounts> {
  const counts: BatchCounts = { created: 0, updated: 0, failed: 0 }

  for (const call of calls) {
    try {
      const executed = await deps.commandBus.execute<Record<string, unknown>, IngestPhoneCallResult>(
        PHONE_CALLS_CALL_INGEST_COMMAND_ID,
        { input: buildIngestInput(call, deps.scope), ctx: deps.commandContext },
      )
      if (executed.result.created) counts.created += 1
      else counts.updated += 1
    } catch (err) {
      // One transaction per call, so a single bad record only bumps `failed` and the rest of
      // the batch still lands.
      counts.failed += 1
      logger.warn('ingest failed for a pulled call', { externalCallId: call.externalCallId, err })
      await emitPhoneCallsEvent('phone_calls.call.ingest_failed', {
        providerKey: TILLIO_PROVIDER_KEY,
        externalCallId: call.externalCallId,
        organizationId: deps.scope.organizationId,
        tenantId: deps.scope.tenantId,
      }).catch(() => undefined)
    }
  }

  return counts
}

type PullFailure = { code: string; message: string }

// The progress bar renders `errorMessage` verbatim and has no path to a translated string, so
// what goes in has to be ours: a provider message could carry Tillio's own wording, an internal
// hostname or a token fragment. The raw error stays in the log, the stable code in the summary.
function describeFailure(err: unknown): PullFailure {
  if (err instanceof TillioApiError) {
    return classifyTillioError(err) === 'environment'
      ? { code: 'provider_unreachable', message: 'Tillio could not be reached or rejected the stored credentials.' }
      : { code: 'provider_error', message: 'Tillio rejected the request for calls.' }
  }
  return { code: 'pull_failed', message: 'The Tillio pull could not be completed.' }
}

function describeTruncation(summary: TillioPullSummary, anomaly: PhoneCallBatchAnomaly | null): PullFailure {
  if (anomaly) {
    return {
      code: 'pull_pagination_anomaly',
      message: `Tillio returned an inconsistent page listing, so the sweep stopped early after ${summary.fetched} calls.`,
    }
  }
  return {
    code: 'pull_truncated',
    message: `Stopped after ${summary.batches} batches with more calls left in the range; ${summary.fetched} calls were ingested.`,
  }
}

// Safe to retry: the ingest command keys on (providerKey, externalCallId) and updates in place,
// so a job the queue replays after a crash repeats work instead of duplicating rows.
export async function runTillioPullJob(params: {
  container: AwilixContainer
  payload: TillioPullJobPayload
  adapter?: PhoneCallProviderAdapter
}): Promise<TillioPullSummary> {
  const { container, payload } = params
  const adapter = params.adapter ?? tillioAdapter
  const scope: IntegrationScope = {
    organizationId: payload.scope.organizationId,
    tenantId: payload.scope.tenantId,
  }

  const progressService = hasEnabledModulesRegistry() && !isModuleEnabled('progress')
    ? undefined
    : tryResolve<ProgressService>(container, 'progressService')
  if (!progressService) throw new Error('[internal] A queued Tillio pull requires the progress service.')
  const progressContext: ProgressServiceContext = {
    tenantId: payload.scope.tenantId,
    organizationId: payload.scope.organizationId,
    userId: payload.scope.userId ?? null,
  }
  const summary: TillioPullSummary = {
    fetched: 0,
    created: 0,
    updated: 0,
    failed: 0,
    batches: 0,
    cancelled: false,
    truncated: false,
    resumeCursor: null,
  }

  await progressService.startJob(payload.progressJobId, progressContext)
  let pendingHeartbeat: Promise<void> | undefined
  const heartbeat = setInterval(() => {
    if (pendingHeartbeat || !progressService.touchJobHeartbeat) return
    pendingHeartbeat = progressService.touchJobHeartbeat(payload.progressJobId, progressContext)
      .catch((error: unknown) => {
        reportTelemetryError(error, { module: 'tillio', code: 'tillio.heartbeat_failed' })
      })
      .finally(() => { pendingHeartbeat = undefined })
  }, HEARTBEAT_INTERVAL_MS)

  try {
    const credentialsService = container.resolve('integrationCredentialsService') as TillioCredentialsService
    const em = container.resolve('em') as EntityManager

    // Not trusted from enqueue time: credentials can rotate or the operator can be detached
    // while the job waits in the queue.
    const { readiness, environment, operator } = await resolvePullContext(credentialsService, em, scope)
    if (readiness.blocker || !environment || !operator) {
      const blocker = readiness.blocker ?? 'environment_not_ready'
      await progressService.failJob(
        payload.progressJobId,
        {
          errorMessage: PULL_BLOCKER_MESSAGES[blocker],
          resultSummary: { ...summary, code: blocker },
        },
        progressContext,
      )
      return summary
    }

    const deps: IngestDeps = {
      commandBus: container.resolve('commandBus') as CommandBus,
      commandContext: buildCommandContext(container, scope, payload.scope.userId ?? null),
      scope,
    }
    const credentials = {
      apiUrl: environment.apiUrl,
      apiKey: environment.apiKey,
      tenantSystemId: environment.tenantSystemId,
      timeZone: environment.timeZone,
      operator: {
        id: operator.id,
        plugin: operator.plugin,
        token: operator.token,
        tenantDomain: operator.tenantDomain,
      },
    }
    const fetchBatch = (cursor: string | null): Promise<NormalizedPhoneCallBatch> =>
      adapter.fetchCalls({
        credentials,
        scope,
        integrationId: TILLIO_INTEGRATION_ID,
        from: zonedDayStart(payload.from, environment.timeZone),
        to: zonedDayEnd(payload.to, environment.timeZone),
        cursor,
        limit: payload.limit ?? null,
      })

    let cursor = payload.cursor ?? null
    let anomaly: PhoneCallBatchAnomaly | null = null

    while (summary.batches < MAX_BATCHES) {
      const cancelled = await progressService.isCancellationRequested(
        payload.progressJobId,
        payload.scope.tenantId,
        payload.scope.organizationId,
      )
      if (cancelled) {
        summary.cancelled = true
        await progressService.markCancelled(payload.progressJobId, progressContext)
        return summary
      }

      const batch = await fetchBatch(cursor)
      const counts = await ingestBatch(batch.calls, deps)

      summary.batches += 1
      const invalid = 'invalidCallCount' in batch && typeof batch.invalidCallCount === 'number' ? batch.invalidCallCount : 0
      summary.fetched += batch.calls.length + invalid
      summary.created += counts.created
      summary.updated += counts.updated
      summary.failed += counts.failed + invalid

      // Tillio reports no range total, so the job carries a processed count without a total
      // and the top bar renders it without a percentage.
      await progressService.updateProgress(
        payload.progressJobId,
        { processedCount: summary.fetched },
        progressContext,
      )

      if (batch.anomaly) {
        anomaly = batch.anomaly
        // Re-running the page we could not trust is safe, because ingest keys on the
        // provider's call id and updates in place.
        summary.resumeCursor = batch.anomalyCursor ?? cursor
        break
      }

      cursor = batch.nextCursor ?? null
      if (!cursor) break
    }

    // A cursor surviving the loop means the batch cap ended it, not the provider.
    if (!anomaly && cursor) summary.resumeCursor = cursor

    if (anomaly || summary.resumeCursor) {
      summary.truncated = true
      const failure = describeTruncation(summary, anomaly)
      logger.warn('the Tillio pull did not cover the whole range', {
        progressJobId: payload.progressJobId,
        code: failure.code,
        anomaly,
        resumeCursor: summary.resumeCursor,
      })
      // No in-between job state exists, and a sweep that silently skipped calls must not read
      // as a clean one. The counts and the resume point ride along so the failure still says
      // what landed and where to pick it up; the calls already ingested stay committed.
      await progressService.failJob(
        payload.progressJobId,
        {
          errorMessage: failure.message,
          resultSummary: { ...summary, code: failure.code, ...(anomaly ? { anomaly } : {}) },
        },
        progressContext,
      )
      return summary
    }

    await progressService.completeJob(
      payload.progressJobId,
      { resultSummary: { ...summary } },
      progressContext,
    )
    return summary
  } catch (err) {
    const failure = describeFailure(err)
    logger.error('the Tillio pull failed', { progressJobId: payload.progressJobId, code: failure.code, err })
    try {
      await progressService.failJob(
        payload.progressJobId,
        {
          errorMessage: failure.message,
          errorStack: err instanceof Error ? err.stack?.slice(0, 10000) : undefined,
          resultSummary: { ...summary, code: failure.code },
        },
        progressContext,
      )
    } catch (failErr) {
      logger.error('failed to mark the pull progress job as failed', {
        progressJobId: payload.progressJobId,
        err: failErr,
      })
    }
    throw err
  } finally {
    clearInterval(heartbeat)
    await pendingHeartbeat
  }
}
