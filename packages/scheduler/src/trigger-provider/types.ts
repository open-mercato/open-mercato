export const SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION = 1 as const

export type SchedulerTriggerProviderEdition = 'oss' | 'enterprise'

export type SchedulerTriggerHealthState = 'healthy' | 'degraded' | 'unknown'

export type SchedulerTriggerMode = 'default' | 'explicit'

export type SchedulerTriggerExecutionBaseline = 'async' | 'local'

export type SchedulerTriggerExecutionTransport = 'baseline-only' | 'routed-queue'

export type SchedulerTriggerProviderErrorCode =
  | 'invalid_configuration'
  | 'invalid_registration'
  | 'not_registered'
  | 'incompatible_provider'
  | 'incompatible_execution_route'
  | 'enterprise_required'
  | 'load_failed'
  | 'not_ready'
  | 'unavailable'
  | 'timeout'

export class SchedulerTriggerProviderError extends Error {
  readonly code: SchedulerTriggerProviderErrorCode
  readonly providerId?: string
  readonly packageName?: string

  constructor(
    code: SchedulerTriggerProviderErrorCode,
    message?: string,
    context?: { providerId?: string; packageName?: string; cause?: unknown },
  ) {
    super(message ?? formatDefaultProviderErrorMessage(code, context), context?.cause ? { cause: context.cause } : undefined)
    this.name = 'SchedulerTriggerProviderError'
    this.code = code
    this.providerId = context?.providerId
    this.packageName = context?.packageName
  }
}

export function isSchedulerTriggerProviderError(error: unknown): error is SchedulerTriggerProviderError {
  return error instanceof SchedulerTriggerProviderError
    || (typeof error === 'object'
      && error !== null
      && (error as { name?: unknown }).name === 'SchedulerTriggerProviderError'
      && typeof (error as { code?: unknown }).code === 'string')
}

function formatDefaultProviderErrorMessage(
  code: SchedulerTriggerProviderErrorCode,
  context?: { providerId?: string; packageName?: string },
): string {
  const target = context?.providerId ?? context?.packageName
  const suffix = target ? ` (${target})` : ''
  switch (code) {
    case 'invalid_configuration':
      return `[internal] Invalid scheduler trigger provider configuration${suffix}.`
    case 'invalid_registration':
      return `[internal] Invalid scheduler trigger provider registration${suffix}.`
    case 'not_registered':
      return `[internal] Selected scheduler trigger provider is not registered in src/providers/scheduler.ts${suffix}.`
    case 'incompatible_provider':
      return `[internal] Selected scheduler trigger provider does not satisfy contract version ${SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION}${suffix}.`
    case 'incompatible_execution_route':
      return `[internal] Selected scheduler trigger provider is incompatible with the configured scheduler-execution queue baseline${suffix}.`
    case 'enterprise_required':
      return `[internal] Selected scheduler trigger provider requires OM_ENABLE_ENTERPRISE_MODULES=true${suffix}.`
    case 'load_failed':
      return `[internal] Failed to load scheduler trigger provider${suffix}.`
    case 'not_ready':
      return `[internal] Scheduler trigger provider runtime is not initialized${suffix}.`
    case 'timeout':
      return `[internal] Scheduler trigger provider operation timed out${suffix}.`
    case 'unavailable':
      return `[internal] Scheduler trigger provider is unavailable${suffix}.`
  }
}

export interface SchedulerTriggerProviderPackageMetadata {
  name: string
  version: string
  openMercato: {
    schedulerTriggerProvider: {
      contractVersion: number
      id: string
      edition: string
    }
  }
}

/**
 * Committed timing projection passed to a trigger provider.
 * Intentionally excludes actor grants, command inputs, queue target payloads,
 * and direct tenant database handles.
 */
export interface SchedulerTimingProjection {
  scheduleId: string
  scopeType: 'system' | 'organization' | 'tenant'
  tenantId: string | null
  organizationId: string | null
  triggerRevision: number
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: string
  nextRunAt: Date | null
}

export type SchedulerTimingChange =
  | { kind: 'upsert'; schedule: SchedulerTimingProjection }
  | { kind: 'remove'; scheduleId: string }

export interface SchedulerScheduleRef {
  scheduleId: string
  scopeType?: 'system' | 'organization' | 'tenant'
  tenantId?: string | null
  organizationId?: string | null
}

export interface SchedulerProviderNextRun {
  nextRunAt: Date
  pattern?: string
  every?: number
  timezone?: string
}

export interface SchedulerOccurrenceRef {
  occurrenceId: string
  scheduleId: string
  scopeType: 'system' | 'organization' | 'tenant'
  tenantId: string | null
  organizationId: string | null
  triggerRevision: number
  scheduledAt: string
}

export interface SchedulerExecutionBacklog {
  count: number
  oldestAgeMs: number | null
  stalled: boolean
}

export interface SchedulerTriggerHealthSnapshot {
  state: SchedulerTriggerHealthState
  observedAt: string | null
  reasonCode?: string
  attentionRequiredCount?: number
  executionBacklog?: SchedulerExecutionBacklog
}

export interface SchedulerTriggerStatusResponse {
  provider: string
  mode: SchedulerTriggerMode
  state: SchedulerTriggerHealthState
  observedAt: string | null
  reasonCode?: string
  executionBacklog?: SchedulerExecutionBacklog
}

export interface SchedulerTriggerProviderCapabilities {
  activeClock: boolean
  requiredExecutionBaseline: SchedulerTriggerExecutionBaseline
  executionTransport?: SchedulerTriggerExecutionTransport
  supportsNativeInspection?: boolean
  supportsExecutionHistory?: boolean
}

export interface SchedulerExecutionRecord {
  id: string
  scheduleId: string
  startedAt: string
  finishedAt: string | null
  status: 'running' | 'completed' | 'failed' | 'waiting'
  triggerType: 'scheduled' | 'manual'
  triggeredByUserId: string | null
  errorMessage: string | null
  errorStack: string | null
  durationMs: number | null
  queueJobId: string
  queueName: string
  attemptsMade: number
  result: unknown
}

export interface SchedulerQueueJobInspection {
  id: string
  name: string
  data: unknown
  state: string
  progress: number | null
  returnvalue: unknown
  failedReason: string | null
  stacktrace: string[] | null
  attemptsMade: number
  processedOn: string | null
  finishedOn: string | null
  logs: string[]
}

/**
 * Host-owned callbacks supplied to active-clock trigger providers (such as
 * PostgreSQL timing) so providers never receive direct tenant DB handles,
 * credentials, or queue target payloads.
 */
export interface SchedulerActiveClockCallbacks {
  reserveDueOccurrences(options: {
    batchSize: number
    leaseOwner: string
    signal: AbortSignal
  }): Promise<{ reservedCount: number; skippedCount: number }>
  publishPendingOccurrences(options: {
    batchSize: number
    leaseOwner: string
    leaseMs: number
    maxAttempts: number
    signal: AbortSignal
  }): Promise<{
    publishedCount: number
    failedCount: number
    oldestPendingAt: Date | null
    pendingCount: number
    attentionRequiredCount: number
    unclaimedCount?: number
    oldestUnclaimedAt?: Date | null
    lastErrorCode?: string | null
  }>
  reconcileStaleClaims?(options: {
    staleAfterMs: number
    signal: AbortSignal
  }): Promise<{ attentionMarkedCount: number }>
  recordHeartbeat(options: {
    deploymentId: string
    providerId: string
    processInstanceId: string
    oldestPendingAt: Date | null
    pendingCount: number
    attentionRequiredCount: number
    unclaimedCount?: number
    oldestUnclaimedAt?: Date | null
    lastErrorCode?: string | null
    signal: AbortSignal
  }): Promise<void>
  pruneOperationalState?(options: {
    settledRetentionMs: number
    heartbeatExpiryMs: number
    batchSize: number
    signal: AbortSignal
  }): Promise<{ prunedOccurrences: number; prunedHeartbeats: number }>
  readDeploymentHealth?(options: {
    deploymentId: string
    providerId: string
    maxHeartbeatAgeMs: number
    maxPendingAgeMs: number
    signal?: AbortSignal
  }): Promise<SchedulerTriggerHealthSnapshot>
}

export interface SchedulerTriggerProvider {
  readonly id: string
  readonly contractVersion: typeof SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION
  readonly packageVersion: string
  readonly edition: SchedulerTriggerProviderEdition
  readonly capabilities: Readonly<SchedulerTriggerProviderCapabilities>
  reconcile(change: SchedulerTimingChange): Promise<void>
  syncAll?(schedules: ReadonlyArray<SchedulerTimingProjection>): Promise<{ registered: number; removed: number }>
  getNextRun(ref: SchedulerScheduleRef, options?: { timeoutMs?: number }): Promise<SchedulerProviderNextRun | null>
  checkHealth(options?: {
    timeoutMs?: number
    signal?: AbortSignal
    callbacks?: Pick<SchedulerActiveClockCallbacks, 'readDeploymentHealth'>
  }): Promise<SchedulerTriggerHealthSnapshot>
  start?(options: { signal: AbortSignal; callbacks: SchedulerActiveClockCallbacks }): Promise<void>
  stop?(): Promise<void>
  close(): Promise<void>
  listNativeSchedules?(): Promise<unknown[]>
  listExecutions?(options: { scheduleId: string; limit: number }): Promise<SchedulerExecutionRecord[]>
  inspectQueueJob?(options: {
    queueName: string
    jobId: string
    authorize?: (jobData: unknown) => Promise<boolean>
  }): Promise<SchedulerQueueJobInspection | null>
}

export interface SchedulerTriggerProviderDefinition {
  readonly id: string
  readonly contractVersion: typeof SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION
  readonly packageVersion: string
  readonly edition: SchedulerTriggerProviderEdition
  readonly capabilities: Readonly<SchedulerTriggerProviderCapabilities>
  createProvider(options?: {
    settings?: unknown
    env?: Record<string, string | undefined>
    signal?: AbortSignal
  }): Promise<SchedulerTriggerProvider> | SchedulerTriggerProvider
}

export interface SchedulerTriggerProviderRegistration {
  packageMetadata: SchedulerTriggerProviderPackageMetadata
  load: () => Promise<SchedulerTriggerProviderDefinition>
  settings?: () => unknown
}

export interface SchedulerTriggerProviderManifest {
  schedulerProviders: ReadonlyArray<SchedulerTriggerProviderRegistration>
}

export type SchedulerTriggerSelection =
  | {
      mode: 'default'
      providerId: 'open-mercato/bullmq' | 'open-mercato/local'
      queueBaseline: SchedulerTriggerExecutionBaseline
    }
  | {
      mode: 'explicit'
      providerId: string
      queueBaseline: SchedulerTriggerExecutionBaseline
    }
