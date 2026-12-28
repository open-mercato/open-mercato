import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AgentTraceExport, type AgentTraceExportStatus } from '../../../data/entities'

const logger = createLogger('agent_orchestrator').child({ component: 'otel-export-health' })

const ERROR_CODE_MAX_LENGTH = 100
const ERROR_CODE_RE = /^[A-Za-z0-9_.:-]+$/
const DESTINATION_ID_MAX_LENGTH = 200

export type OtelExportHealth = {
  lastSuccessAt: string | null
  lastErrorAt: string | null
  lastErrorCode: string | null
}

export const EMPTY_OTEL_EXPORT_HEALTH: OtelExportHealth = {
  lastSuccessAt: null,
  lastErrorAt: null,
  lastErrorCode: null,
}

export type OtelExportScope = { tenantId: string; organizationId: string }

export type OtelExportOutcome = {
  scope: OtelExportScope
  /** `null` for a settings test span, which belongs to no run. */
  agentRunId: string | null
  /** Destination kind (`deployment` / `integration`); never an endpoint URL or header. */
  destinationId: string | null
  /** 1-based attempt that produced this outcome. */
  attempts?: number
  at?: Date
} & ({ outcome: 'success' } | { outcome: 'error'; errorCode: string })

function forkEm(container: AwilixContainer): EntityManager {
  return (container.resolve('em') as EntityManager).fork()
}

function sanitizeErrorCode(code: string): string {
  const trimmed = code.trim().slice(0, ERROR_CODE_MAX_LENGTH)
  return ERROR_CODE_RE.test(trimmed) ? trimmed : 'unknown'
}

function sanitizeDestinationId(destinationId: string | null): string | null {
  if (destinationId === null) return null
  const trimmed = destinationId.trim().slice(0, DESTINATION_ID_MAX_LENGTH)
  return trimmed.length > 0 && ERROR_CODE_RE.test(trimmed) ? trimmed : null
}

function sanitizeAttempts(attempts: number | undefined): number {
  return typeof attempts === 'number' && Number.isSafeInteger(attempts) && attempts >= 1 ? attempts : 1
}

/**
 * Appends one OTel export outcome to `agent_trace_exports`. Every outcome is
 * its own row, so concurrent export jobs never overwrite each other. Never
 * throws: a write failure is logged and reported, and the export carries on.
 */
export async function recordOtelExportOutcome(container: AwilixContainer, record: OtelExportOutcome): Promise<void> {
  const { scope } = record
  try {
    const at = record.at ?? new Date()
    const status: AgentTraceExportStatus = record.outcome === 'success' ? 'ok' : 'error'
    const em = forkEm(container)
    const row = em.create(AgentTraceExport, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      agentRunId: record.agentRunId,
      destinationId: sanitizeDestinationId(record.destinationId),
      status,
      errorCode: record.outcome === 'error' ? sanitizeErrorCode(record.errorCode) : null,
      attempts: sanitizeAttempts(record.attempts),
      exportedAt: record.outcome === 'success' ? at : null,
      createdAt: at,
      updatedAt: at,
    })
    em.persist(row)
    await em.flush()
  } catch (error) {
    logger.warn('otel export outcome write failed', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.otel_export_health_write_failed',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
  }
}

async function latestWithStatus(
  em: EntityManager,
  scope: OtelExportScope,
  status: AgentTraceExportStatus,
): Promise<AgentTraceExport | null> {
  return findOneWithDecryption(
    em,
    AgentTraceExport,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, status },
    { orderBy: { createdAt: 'desc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

/**
 * The organization's last OTel export success and error, read from the
 * latest `agent_trace_exports` row per status. Never throws: any failure
 * yields the empty health record.
 */
export async function readOtelExportHealth(
  container: AwilixContainer,
  scope: OtelExportScope,
): Promise<OtelExportHealth> {
  try {
    const em = forkEm(container)
    const [success, failure] = await Promise.all([
      latestWithStatus(em, scope, 'ok'),
      latestWithStatus(em, scope, 'error'),
    ])
    return {
      lastSuccessAt: success ? (success.exportedAt ?? success.createdAt).toISOString() : null,
      lastErrorAt: failure ? failure.createdAt.toISOString() : null,
      lastErrorCode: failure?.errorCode ?? null,
    }
  } catch (error) {
    logger.warn('otel export health unreadable', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.otel_export_health_read_failed',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
    return { ...EMPTY_OTEL_EXPORT_HEALTH }
  }
}
