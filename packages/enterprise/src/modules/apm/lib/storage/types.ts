export type ApmRange = '1h' | '6h' | '24h' | '7d' | '30d'

export type ApmSignalType =
  | 'runtime'
  | 'db_pool'
  | 'db_replica'
  | 'cache'
  | 'queue'
  | 'conflict'
  | 'command'
  | 'encryption'
  | 'enricher'

export type ApmInstanceRole = 'server' | 'worker'

export type ApmIsolationState =
  | 'unconfigured'
  | 'unverified_pending_probe'
  | 'migration_pending'
  | 'ready'
  | 'permanently_disabled_isolation_violation'

export type ApmClusterIdentityStatus = 'same' | 'distinct' | 'unverifiable'

export type ApmFatalCode = 'same_as_app_database' | 'same_pg_cluster'

export class ApmStartupFatalError extends Error {
  readonly code: ApmFatalCode
  readonly isApmStartupFatal = true

  constructor(code: ApmFatalCode, message: string) {
    super(message)
    this.name = 'ApmStartupFatalError'
    this.code = code
  }
}

export function isApmStartupFatalError(error: unknown): error is ApmStartupFatalError {
  return (
    error instanceof ApmStartupFatalError
    || (
      typeof error === 'object'
      && error !== null
      && (error as { isApmStartupFatal?: unknown }).isApmStartupFatal === true
    )
  )
}

export type ApmHttpBucketInput = {
  bucketTs: string
  instanceId: string
  routeKey: string
  moduleId: string
  reqCount: number
  okCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  apdexS: number
  apdexT: number
  apdexF: number
  bucketsAll: number[]
  bucketsOk: number[]
  partial: boolean
}

export type ApmSignalBucketInput = {
  bucketTs: string
  instanceId: string
  seriesId: string
  signalType: ApmSignalType
  metricName: string
  targetKey: string
  variant: string
  sampleCount: number
  valSum: number
  valMin: number
  valMax: number
  hist: number[] | null
  partial: boolean
}

export type ApmTenantHealthInput = {
  bucketTs: string
  instanceId: string
  tenantId: string
  reqCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  bucketsAll: number[]
  queueJobs: number
  queueFailed: number
  queueMsSum: number
}

export type ApmCompletenessInput = {
  bucketTs: string
  instanceId: string
  droppedEvents: number
  flushFailures: number
  breakerOpenSeconds: number
  routeOverflowHits: number
  tenantOverflowHits: number
  conflictDroppedRows: number
}

export type ApmInstanceHeartbeatInput = {
  instanceId: string
  role: ApmInstanceRole
  hostname: string
  pid: number
  appVersion: string | null
  startedAt: string
  lastSeenAt: string
  stoppedAt?: string | null
}

export type ApmWindowPayload = {
  httpBuckets: ApmHttpBucketInput[]
  signalBuckets: ApmSignalBucketInput[]
  tenantHealthBuckets: ApmTenantHealthInput[]
  completeness: ApmCompletenessInput | null
  heartbeat: ApmInstanceHeartbeatInput
}

export type ApmWriteWindowResult = {
  conflictDroppedRows: number
}

export type ApmIsolationCheckResult = {
  ok: true
  sharedClusterWarning: boolean
  clusterIdentity: ApmClusterIdentityStatus
  clusterIdentityVerified: boolean
}

export type ApmProbeResult = {
  configured: boolean
  ok: boolean
  latencyMs: number
  isolationState: ApmIsolationState
  clusterIdentityVerified: boolean | null
  partitionHorizonDays: number | null
  detail?: string
}

export type ApmNormalizedHttpSeriesRow = {
  bucketTs: string
  reqCount: number
  okCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  apdexS: number
  apdexT: number
  apdexF: number
  bucketsAll: number[]
  bucketsOk: number[]
}

export type ApmNormalizedEndpointRow = {
  routeKey: string
  moduleId: string
  reqCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  bucketsAll: number[]
}

export type ApmNormalizedSignalSummaryRow = {
  signalType: ApmSignalType
  metricName: string
  targetKey: string
  variant: string
  sampleCount: number
  valSum: number
  valMin: number
  valMax: number
  hist: number[] | null
}

export type ApmNormalizedRuntimePointRow = {
  bucketTs: string
  metricName: string
  targetKey: string
  variant: string
  sampleCount: number
  valSum: number
  valMax: number
}

export type ApmNormalizedTenantRow = {
  tenantId: string
  reqCount: number
  err5xxCount: number
  conflict409Count: number
  sloMet: number
  sloTotal: number
  bucketsAll: number[]
  queueJobs: number
  queueFailed: number
  queueMsSum: number
}

export type ApmTenantHealthSummary = {
  observedTenantCount: number
  degradedTenantCount: number
}

export type ApmNormalizedInstanceRow = {
  instanceId: string
  role: ApmInstanceRole
  hostname: string
  pid: number
  appVersion: string | null
  startedAt: string
  lastSeenAt: string
  stoppedAt: string | null
}

export type ApmNormalizedCompletenessTotals = {
  droppedEvents: number
  flushFailures: number
  breakerOpenSeconds: number
  routeOverflowHits: number
  tenantOverflowHits: number
  conflictDroppedRows: number
}

export type ApmOverviewRawData = {
  range: ApmRange
  windowStartIso: string
  windowEndIso: string
  httpSeries: ApmNormalizedHttpSeriesRow[]
  liveTailHttp: ApmNormalizedHttpSeriesRow[]
  topEndpoints: ApmNormalizedEndpointRow[]
  liveSignals: ApmNormalizedSignalSummaryRow[]
  windowSignals: ApmNormalizedSignalSummaryRow[]
  runtimeSeries: ApmNormalizedRuntimePointRow[]
  tenantHealth: ApmNormalizedTenantRow[]
  tenantHealthSummary?: ApmTenantHealthSummary
  instances: ApmNormalizedInstanceRow[]
  completeness: ApmNormalizedCompletenessTotals
  usedColdStartFallback: boolean
}

export type ApmMigrateOptions = {
  mode?: 'blocking' | 'try'
  timeoutMs?: number
  lockTimeoutMs?: number
}

export type ApmMigrateResult = {
  appliedVersions: string[]
  lockAcquired: boolean
}

export interface ApmStorage {
  getIsolationState(): ApmIsolationState
  hasSharedClusterWarning(): boolean
  isClusterIdentityVerified(): boolean | null
  verifyIsolation(options?: { deferOnUnavailable?: boolean; timeoutMs?: number }): Promise<ApmIsolationCheckResult | null>
  migrate(options?: ApmMigrateOptions): Promise<ApmMigrateResult>
  writeWindow(payload: ApmWindowPayload): Promise<ApmWriteWindowResult>
  upsertHeartbeat(heartbeat: ApmInstanceHeartbeatInput): Promise<void>
  markInstanceStopped(instanceId: string, stoppedAtIso: string): Promise<void>
  runMaintenance(nowMs?: number): Promise<{ lockAcquired: boolean; partitionsCreated: number; partitionsDropped: number }>
  probe(): Promise<ApmProbeResult>
  queryOverview(range: ApmRange, nowMs?: number): Promise<ApmOverviewRawData>
  close(): Promise<void>
}
