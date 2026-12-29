import { randomUUID } from 'node:crypto'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  getTelemetryRuntime,
  recordTelemetryMetric,
  reportTelemetryError,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { AiToolDefinition, McpToolDefinition, ToolExecutionResult } from './types'

const logger = createLogger('ai_assistant').child({ component: 'mcp-audit' })

export const MCP_AUDIT_RESOURCE_KIND = 'ai_assistant.mcp_tool_call'
export const MCP_AUDIT_ACCESS_TYPE = 'call'
export const MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND = 'ai_assistant.mcp_transport_auth'
export const MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE = 'auth'
export const MCP_TRANSPORT_AUTH_REJECTION_METRIC_NAME = 'om.mcp.transport_auth.rejected' as const
export const MCP_TRANSPORT_AUTH_REJECTION_METRIC_UNIT = '{rejection}' as const
export const MCP_TRANSPORT_AUTH_LOG_WINDOW_MS = 60_000
export const MCP_TRANSPORT_AUTH_LOG_MAX_KEYS = 1024
export const MCP_TRANSPORT_AUTH_AUDIT_WINDOW_MS = 60_000
export const MCP_TRANSPORT_AUTH_AUDIT_MAX_KEYS = 1024
export const MCP_TRANSPORT_AUTH_AUDIT_RETRY_DELAY_MS = 5_000
export const MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW = 3
export const MCP_AUDIT_WRITE_TIMEOUT_MS = 500
export const CORRELATION_ID_HEADER = 'x-correlation-id'
export const MAX_AUDIT_ARG_KEYS = 64
export const MAX_AUDIT_ARG_KEY_LENGTH = 128

const SESSION_TOKEN_ARG_KEY = '_sessionToken'
const CORRELATION_ID_MAX_LENGTH = 128
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/
const GENERATED_API_KEY_PATTERN = /^(omk_[0-9a-f]{8})\.[0-9a-f]{48}$/
const WELL_FORMED_API_KEY_PREFIX_PATTERN = /^omk_[0-9a-f]{8}$/
const MAX_REMOTE_ADDRESS_LENGTH = 128

export type McpAuditChannel = 'mcp' | 'tools-api' | 'external-runtime'

export type McpAuditServer = 'http' | 'dev' | 'stdio'

export type McpAuditPrincipal = 'session' | 'api_key' | 'external_runtime'

export type McpAuditOutcome =
  | 'ok'
  | 'denied'
  | 'invalid_input'
  | 'error'
  | 'mutation_denied'
  | 'pending_approval'
  | 'dispatcher_unavailable'

export type McpToolCallAuditEntry = {
  toolName: string
  tenantId: string | null
  organizationId: string | null
  sessionUserId?: string | null
  apiKeySessionUserId?: string | null
  apiKeyCreatedBy?: string | null
  channel: McpAuditChannel
  mcpServer: McpAuditServer | null
  apiKeyId?: string | null
  sessionKeyId?: string | null
  principal: McpAuditPrincipal
  outcome: McpAuditOutcome
  errorCode?: string | null
  durationMs: number
  isMutation: boolean
  agentId?: string | null
  aiAgentRunId?: string | null
  agentRunId?: string | null
  pendingActionIds?: string[] | null
  correlationId: string
  args: unknown
}

export type McpAuditIdentity = {
  apiKeyId: string | null
  apiKeySessionUserId: string | null
  apiKeyCreatedBy: string | null
  sessionUserId: string | null
}

export const EMPTY_MCP_AUDIT_IDENTITY: McpAuditIdentity = {
  apiKeyId: null,
  apiKeySessionUserId: null,
  apiKeyCreatedBy: null,
  sessionUserId: null,
}

export type McpAuditAccessLogInput = {
  tenantId: string | null
  organizationId: string | null
  actorUserId: string | null
  resourceKind: string
  resourceId: string
  accessType: string
  context: Record<string, unknown>
}

type AccessLogWriter = {
  log(input: McpAuditAccessLogInput): Promise<unknown>
}

type ServiceResolver = {
  resolve<T>(name: string): T
}

const ERROR_CODE_OUTCOMES: Record<string, McpAuditOutcome> = {
  UNAUTHORIZED: 'denied',
  NOT_FOUND: 'denied',
  VALIDATION_ERROR: 'invalid_input',
  EXECUTION_ERROR: 'error',
  MUTATION_REQUIRES_APPROVAL: 'mutation_denied',
  MUTATION_REQUESTER_UNRESOLVED: 'mutation_denied',
  DISPATCHER_UNAVAILABLE: 'dispatcher_unavailable',
  AGENT_DISPATCHER_UNAVAILABLE: 'dispatcher_unavailable',
  AGENT_POLICY_DENIED: 'denied',
  RATE_LIMITED: 'denied',
  RATE_LIMIT_UNAVAILABLE: 'error',
  NOT_EXPOSED: 'denied',
  SUBJECT_MISMATCH: 'denied',
  MUTATION_NOT_ALLOWED: 'mutation_denied',
}

export function extractArgKeys(input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  return Object.keys(input)
    .filter((key) => key !== SESSION_TOKEN_ARG_KEY)
    .slice(0, MAX_AUDIT_ARG_KEYS)
    .map((key) => key.slice(0, MAX_AUDIT_ARG_KEY_LENGTH))
}

export function resolveCorrelationId(headerValue: string | null | undefined): string {
  if (typeof headerValue !== 'string') return randomUUID()
  const candidate = headerValue.trim()
  if (
    candidate.length === 0 ||
    candidate.length > CORRELATION_ID_MAX_LENGTH ||
    !CORRELATION_ID_PATTERN.test(candidate)
  ) {
    return randomUUID()
  }
  return candidate
}

export function isMutationTool(tool: McpToolDefinition | undefined): boolean {
  return (tool as AiToolDefinition | undefined)?.isMutation === true
}

export function attachCorrelationMeta<T extends object>(
  result: T,
  correlationId: string,
): T & { _meta: { correlationId: string } } {
  return { ...result, _meta: { correlationId } }
}

export function mapToolResultToAuditOutcome(
  result: ToolExecutionResult & { pendingApproval?: unknown },
): McpAuditOutcome {
  if (result.pendingApproval) return result.pendingApproval.recovered ? 'ok' : 'pending_approval'
  if (result.success) return 'ok'
  const errorCode: string | undefined = result.errorCode
  if (!errorCode) return 'error'
  return ERROR_CODE_OUTCOMES[errorCode] ?? 'error'
}

export function resolveAuditActorUserId(
  entry: Pick<McpToolCallAuditEntry, 'sessionUserId' | 'apiKeySessionUserId' | 'apiKeyCreatedBy'>,
): string | null {
  return entry.sessionUserId ?? entry.apiKeySessionUserId ?? entry.apiKeyCreatedBy ?? null
}

export function buildMcpAuditAccessLogInput(entry: McpToolCallAuditEntry): McpAuditAccessLogInput {
  return {
    tenantId: entry.tenantId,
    organizationId: entry.organizationId,
    actorUserId: resolveAuditActorUserId(entry),
    resourceKind: MCP_AUDIT_RESOURCE_KIND,
    resourceId: entry.toolName,
    accessType: MCP_AUDIT_ACCESS_TYPE,
    context: {
      channel: entry.channel,
      mcpServer: entry.mcpServer,
      apiKeyId: entry.apiKeyId ?? null,
      sessionKeyId: entry.sessionKeyId ?? null,
      principal: entry.principal,
      outcome: entry.outcome,
      errorCode: entry.errorCode ?? null,
      durationMs: entry.durationMs,
      isMutation: entry.isMutation,
      agentId: entry.agentId ?? null,
      aiAgentRunId: entry.aiAgentRunId ?? null,
      agentRunId: entry.agentRunId ?? null,
      pendingActionIds: entry.pendingActionIds ?? null,
      correlationId: entry.correlationId,
      argKeys: extractArgKeys(entry.args),
    },
  }
}

function tryResolveAccessLogService(container: ServiceResolver | null | undefined): AccessLogWriter | undefined {
  if (!container) return undefined
  try {
    const service = container.resolve<AccessLogWriter | undefined>('accessLogService')
    if (service && typeof service.log === 'function') return service
    return undefined
  } catch {
    return undefined
  }
}

type BoundedWriteResult = { status: 'written' } | { status: 'dropped' } | { status: 'timeout' }

function writeWithinBound(service: AccessLogWriter, input: McpAuditAccessLogInput): Promise<BoundedWriteResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<BoundedWriteResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), MCP_AUDIT_WRITE_TIMEOUT_MS)
  })
  const write = Promise.resolve()
    .then(() => service.log(input))
    .then((written): BoundedWriteResult => (written === null ? { status: 'dropped' } : { status: 'written' }))
  write.catch(() => undefined)
  return Promise.race([write, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export async function recordMcpToolCall(
  container: ServiceResolver | null | undefined,
  entry: McpToolCallAuditEntry,
): Promise<void> {
  const correlationId = entry.correlationId
  const toolName = entry.toolName
  if (!toolName) {
    logger.warn('MCP tool-call audit row skipped: missing tool name', { correlationId })
    return
  }
  const service = tryResolveAccessLogService(container)
  if (!service) {
    logger.warn('MCP tool-call audit row dropped: accessLogService unavailable', { correlationId, toolName })
    return
  }
  try {
    const result = await writeWithinBound(service, buildMcpAuditAccessLogInput(entry))
    if (result.status === 'timeout') {
      logger.warn('MCP tool-call audit write abandoned after timeout', {
        correlationId,
        toolName,
        timeoutMs: MCP_AUDIT_WRITE_TIMEOUT_MS,
      })
    }
  } catch (error) {
    logger.warn('MCP tool-call audit write failed', { correlationId, toolName, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.mcp_audit_write_failed',
      attributes: { correlationId, toolName },
    })
  }
}

export type McpTransportAuthAuditReason = 'session_token_invalid' | 'tenant_inactive'

export type McpTransportAuthRejectionReason =
  | 'api_key_missing'
  | 'invalid_or_expired'
  | 'throttled'
  | McpTransportAuthAuditReason

export type McpTransportAuthAuditEntry = {
  tenantId: string | null
  organizationId: string | null
  apiKeyId: string | null
  apiKeySessionUserId?: string | null
  apiKeyCreatedBy?: string | null
  reason: McpTransportAuthAuditReason
  correlationId: string
  mcpServer: McpAuditServer
  suppressedCount?: number
}

export type LogTransportAuthRejectionInput = {
  reason: McpTransportAuthRejectionReason
  keyPrefix?: string | null
  remoteAddress?: string | null
  correlationId: string
  mcpServer?: McpAuditServer
}

export type TransportAuthRejectionLogPayload = {
  reason: McpTransportAuthRejectionReason
  mcpServer: McpAuditServer
  keyPrefix: string | null
  remoteAddress: string
  correlationId: string
  suppressedCount: number
}

export type TransportAuthRejectionLoggerOptions = {
  windowMs?: number
  maxKeys?: number
  now?: () => number
  onWarn?: (message: string, payload: TransportAuthRejectionLogPayload) => void
  onMetric?: (reason: McpTransportAuthRejectionReason, mcpServer: McpAuditServer) => void
}

/**
 * Extract the stored, non-secret 12-character prefix (`omk_<8 hex>`) from a
 * generated API key secret (`omk_<8 hex>.<48 hex>`). Returns `null` for any
 * malformed value so arbitrary header content or secret bytes are never logged.
 */
export function extractSafeApiKeyPrefix(secret: string | null | undefined): string | null {
  if (typeof secret !== 'string') return null
  return GENERATED_API_KEY_PATTERN.exec(secret)?.[1] ?? null
}

function sanitizeKeyPrefix(keyPrefix: string | null | undefined): string | null {
  if (typeof keyPrefix !== 'string') return null
  return WELL_FORMED_API_KEY_PREFIX_PATTERN.test(keyPrefix) ? keyPrefix : null
}

function sanitizeRemoteAddress(remoteAddress: string | null | undefined): string {
  if (typeof remoteAddress !== 'string') return 'unknown'
  const trimmed = remoteAddress.trim()
  if (trimmed.length === 0) return 'unknown'
  return trimmed.slice(0, MAX_REMOTE_ADDRESS_LENGTH)
}

function recordTransportAuthRejectionMetric(
  reason: McpTransportAuthRejectionReason,
  mcpServer: McpAuditServer,
): void {
  try {
    recordTelemetryMetric({
      kind: 'counter',
      name: MCP_TRANSPORT_AUTH_REJECTION_METRIC_NAME,
      value: 1,
      unit: MCP_TRANSPORT_AUTH_REJECTION_METRIC_UNIT,
      labels: { reason, server: mcpServer },
    })
  } catch (error) {
    try {
      reportTelemetryError(error, {
        module: 'ai_assistant',
        code: 'ai_assistant.mcp_transport_auth_metric_failed',
        attributes: { reason, server: mcpServer },
      })
    } catch {
      // Never disrupt an auth rejection path on telemetry sink failure.
    }
  }
}

export function buildMcpTransportAuthAuditAccessLogInput(
  entry: McpTransportAuthAuditEntry,
): McpAuditAccessLogInput {
  return {
    tenantId: entry.tenantId,
    organizationId: entry.organizationId,
    actorUserId: entry.apiKeySessionUserId ?? entry.apiKeyCreatedBy ?? null,
    resourceKind: MCP_TRANSPORT_AUTH_AUDIT_RESOURCE_KIND,
    resourceId: entry.apiKeyId ?? entry.reason,
    accessType: MCP_TRANSPORT_AUTH_AUDIT_ACCESS_TYPE,
    context: {
      channel: 'mcp',
      mcpServer: entry.mcpServer,
      apiKeyId: entry.apiKeyId ?? null,
      principal: 'api_key',
      outcome: 'denied',
      reason: entry.reason,
      correlationId: entry.correlationId,
      suppressedCount: entry.suppressedCount ?? 0,
    },
  }
}

type SuppressedWindowBucket = {
  windowStartedAt: number
  suppressed: number
}

type SuppressedWindowDecision =
  | { allowed: true; suppressedCount: number }
  | { allowed: false }

function createSuppressedWindowGate(options: {
  windowMs: number
  maxKeys: number
  now: () => number
}) {
  const { windowMs, maxKeys, now: nowFn } = options
  const buckets = new Map<string, SuppressedWindowBucket>()

  const evictIfNeeded = (now: number) => {
    if (buckets.size < maxKeys) return
    for (const [key, bucket] of buckets) {
      if (now - bucket.windowStartedAt >= windowMs) {
        buckets.delete(key)
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value
      if (oldestKey === undefined) break
      buckets.delete(oldestKey)
    }
  }

  return {
    admit(bucketKey: string): SuppressedWindowDecision {
      const now = nowFn()
      const existing = buckets.get(bucketKey)

      if (existing && now - existing.windowStartedAt < windowMs) {
        existing.suppressed += 1
        return { allowed: false }
      }

      const suppressedCount = existing ? existing.suppressed : 0
      if (existing) {
        buckets.delete(bucketKey)
      } else {
        evictIfNeeded(now)
      }
      buckets.set(bucketKey, { windowStartedAt: now, suppressed: 0 })
      return { allowed: true, suppressedCount }
    },
    reset(): void {
      buckets.clear()
    },
    size(): number {
      return buckets.size
    },
  }
}

export type TransportAuthFailureRecorderOptions = {
  windowMs?: number
  maxKeys?: number
  retryDelayMs?: number
  maxAttemptsPerWindow?: number
  now?: () => number
  onMetric?: (reason: McpTransportAuthRejectionReason, mcpServer: McpAuditServer) => void
}

type TransportAuthFailureBucket = {
  windowStartedAt: number
  nextAttemptAt: number
  inFlight: boolean
  suppressed: number
  failedAttempts: number
}

export function createTransportAuthFailureRecorder(options: TransportAuthFailureRecorderOptions = {}) {
  const windowMs = options.windowMs ?? MCP_TRANSPORT_AUTH_AUDIT_WINDOW_MS
  const maxKeys = Math.max(1, options.maxKeys ?? MCP_TRANSPORT_AUTH_AUDIT_MAX_KEYS)
  const retryDelayMs = Math.max(
    0,
    Math.min(windowMs, options.retryDelayMs ?? MCP_TRANSPORT_AUTH_AUDIT_RETRY_DELAY_MS),
  )
  const maxAttemptsPerWindow = Math.max(
    1,
    options.maxAttemptsPerWindow ?? MCP_TRANSPORT_AUTH_AUDIT_MAX_ATTEMPTS_PER_WINDOW,
  )
  const nowFn = options.now ?? (() => Date.now())
  const metricFn = options.onMetric ?? recordTransportAuthRejectionMetric
  const buckets = new Map<string, TransportAuthFailureBucket>()

  const evictIfNeeded = (now: number) => {
    if (buckets.size < maxKeys) return
    for (const [key, bucket] of buckets) {
      if (!bucket.inFlight && now - bucket.windowStartedAt >= windowMs) {
        buckets.delete(key)
      }
    }
    if (buckets.size < maxKeys) return
    for (const [key, bucket] of buckets) {
      if (!bucket.inFlight) {
        buckets.delete(key)
        if (buckets.size < maxKeys) return
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value
      if (oldestKey === undefined) break
      buckets.delete(oldestKey)
    }
  }

  const admit = (
    bucketKey: string,
  ):
    | { allowed: true; bucket: TransportAuthFailureBucket; admittedAt: number; suppressedCount: number }
    | { allowed: false } => {
    const now = nowFn()
    const existing = buckets.get(bucketKey)

    if (existing) {
      if (existing.inFlight) {
        existing.suppressed += 1
        return { allowed: false }
      }
      const windowExpired = now - existing.windowStartedAt >= windowMs
      if (!windowExpired && now < existing.nextAttemptAt) {
        existing.suppressed += 1
        return { allowed: false }
      }
      const suppressedCount = existing.suppressed
      existing.suppressed = 0
      existing.inFlight = true
      if (windowExpired) {
        existing.windowStartedAt = now
        existing.failedAttempts = 0
      }
      buckets.delete(bucketKey)
      buckets.set(bucketKey, existing)
      return { allowed: true, bucket: existing, admittedAt: now, suppressedCount }
    }

    evictIfNeeded(now)
    const bucket: TransportAuthFailureBucket = {
      windowStartedAt: now,
      nextAttemptAt: now + windowMs,
      inFlight: true,
      suppressed: 0,
      failedAttempts: 0,
    }
    buckets.set(bucketKey, bucket)
    return { allowed: true, bucket, admittedAt: now, suppressedCount: 0 }
  }

  const markConfirmed = (bucketKey: string, bucket: TransportAuthFailureBucket, admittedAt: number) => {
    if (buckets.get(bucketKey) !== bucket) return
    bucket.inFlight = false
    bucket.failedAttempts = 0
    bucket.windowStartedAt = admittedAt
    bucket.nextAttemptAt = admittedAt + windowMs
  }

  const markDefinitiveFailure = (
    bucketKey: string,
    bucket: TransportAuthFailureBucket,
    carriedSuppressed: number,
  ) => {
    if (buckets.get(bucketKey) !== bucket) return
    const settledAt = nowFn()
    bucket.inFlight = false
    bucket.failedAttempts += 1
    bucket.suppressed += carriedSuppressed + 1
    const windowEnd = bucket.windowStartedAt + windowMs
    bucket.nextAttemptAt =
      bucket.failedAttempts < maxAttemptsPerWindow
        ? Math.min(windowEnd, settledAt + retryDelayMs)
        : windowEnd
  }

  return {
    async record(
      container: ServiceResolver | null | undefined,
      entry: McpTransportAuthAuditEntry,
    ): Promise<boolean> {
      const correlationId = entry.correlationId
      const reason = entry.reason
      metricFn(reason, entry.mcpServer)

      const bucketKey = `${entry.mcpServer}:${reason}:${entry.apiKeyId ?? 'unknown'}`
      const decision = admit(bucketKey)
      if (!decision.allowed) return false

      const { bucket, admittedAt, suppressedCount } = decision
      const service = tryResolveAccessLogService(container)
      if (!service) {
        markDefinitiveFailure(bucketKey, bucket, suppressedCount)
        logger.warn('MCP transport auth audit row dropped: accessLogService unavailable', {
          correlationId,
          reason,
          mcpServer: entry.mcpServer,
          suppressedCount,
        })
        return false
      }
      try {
        const result = await writeWithinBound(
          service,
          buildMcpTransportAuthAuditAccessLogInput({ ...entry, suppressedCount }),
        )
        if (result.status === 'written') {
          markConfirmed(bucketKey, bucket, admittedAt)
          return true
        }
        if (result.status === 'dropped') {
          markDefinitiveFailure(bucketKey, bucket, suppressedCount)
          logger.warn('MCP transport auth audit row dropped: accessLogService refused write', {
            correlationId,
            reason,
            mcpServer: entry.mcpServer,
            suppressedCount,
          })
          return false
        }
        markConfirmed(bucketKey, bucket, admittedAt)
        logger.warn('MCP transport auth audit write abandoned after timeout', {
          correlationId,
          reason,
          mcpServer: entry.mcpServer,
          suppressedCount,
          timeoutMs: MCP_AUDIT_WRITE_TIMEOUT_MS,
        })
        return false
      } catch (error) {
        markDefinitiveFailure(bucketKey, bucket, suppressedCount)
        logger.warn('MCP transport auth audit write failed', {
          correlationId,
          reason,
          mcpServer: entry.mcpServer,
          suppressedCount,
          err: error,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'ai_assistant',
          code: 'ai_assistant.mcp_transport_auth_audit_write_failed',
          attributes: { correlationId, reason, mcpServer: entry.mcpServer },
        })
        return false
      }
    },
    reset(): void {
      buckets.clear()
    },
    size(): number {
      return buckets.size
    },
  }
}

const defaultTransportAuthFailureRecorder = createTransportAuthFailureRecorder()

export async function recordMcpTransportAuthFailure(
  container: ServiceResolver | null | undefined,
  entry: McpTransportAuthAuditEntry,
): Promise<void> {
  await defaultTransportAuthFailureRecorder.record(container, entry)
}

export function createTransportAuthRejectionLogger(options: TransportAuthRejectionLoggerOptions = {}) {
  const windowMs = options.windowMs ?? MCP_TRANSPORT_AUTH_LOG_WINDOW_MS
  const maxKeys = Math.max(1, options.maxKeys ?? MCP_TRANSPORT_AUTH_LOG_MAX_KEYS)
  const nowFn = options.now ?? (() => Date.now())
  const warnFn =
    options.onWarn ?? ((message: string, payload: TransportAuthRejectionLogPayload) => logger.warn(message, payload))
  const metricFn = options.onMetric ?? recordTransportAuthRejectionMetric
  const gate = createSuppressedWindowGate({ windowMs, maxKeys, now: nowFn })

  return {
    log(input: LogTransportAuthRejectionInput): boolean {
      const mcpServer: McpAuditServer = input.mcpServer ?? 'http'
      const remoteAddress = sanitizeRemoteAddress(input.remoteAddress)
      const keyPrefix = sanitizeKeyPrefix(input.keyPrefix)
      metricFn(input.reason, mcpServer)

      const bucketKey = `${mcpServer}:${input.reason}:${remoteAddress}`
      const decision = gate.admit(bucketKey)
      if (!decision.allowed) return false

      warnFn('MCP transport authentication rejected', {
        reason: input.reason,
        mcpServer,
        keyPrefix,
        remoteAddress,
        correlationId: input.correlationId,
        suppressedCount: decision.suppressedCount,
      })
      return true
    },
    reset(): void {
      gate.reset()
    },
    size(): number {
      return gate.size()
    },
  }
}

const defaultTransportAuthRejectionLogger = createTransportAuthRejectionLogger()

export function logTransportAuthRejection(input: LogTransportAuthRejectionInput): boolean {
  return defaultTransportAuthRejectionLogger.log(input)
}

export function resetTransportAuthAuditStateForTests(): void {
  defaultTransportAuthFailureRecorder.reset()
}

export function resetTransportAuthRejectionLogStateForTests(): void {
  defaultTransportAuthRejectionLogger.reset()
  defaultTransportAuthFailureRecorder.reset()
}
