import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AGENT_RUN_WAITING_EXTERNAL_STATUS, AgentRun, type AgentRunStatus } from '../../data/entities'

export type ExternalToolRunScope = { tenantId: string; organizationId: string }

export type ExternalToolRun = {
  id: string
  tenantId: string
  organizationId: string
  agentId: string
  status: AgentRunStatus
  runtime: string | null
  externalRunner: string | null
  externalExpiresAt: Date | null
  workflowInstanceId: string | null
  parentRunId: string | null
}

/**
 * Only a run parked in `waiting_external` whose deadline has not passed accepts
 * external tool calls; past `external_expires_at` the sweeper is about to fail it.
 */
export function isExternalToolRunCallable(
  run: Pick<ExternalToolRun, 'status' | 'externalExpiresAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (run.status !== AGENT_RUN_WAITING_EXTERNAL_STATUS) return false
  return !run.externalExpiresAt || run.externalExpiresAt.getTime() > nowMs
}

/** The runtime key an external tool call is attributed to: the registered runner, else the run's runtime label. */
export function externalToolRuntimeKey(run: Pick<ExternalToolRun, 'externalRunner' | 'runtime'>): string {
  return run.externalRunner ?? run.runtime ?? 'external'
}

/**
 * Loads a live run by id, pinned to the caller's stored tenant and organization.
 * A run of another tenant or organization reads as missing.
 */
export async function loadExternalToolRun(
  em: EntityManager,
  runId: string,
  scope: ExternalToolRunScope,
): Promise<ExternalToolRun | null> {
  const run = await findOneWithDecryption(
    em,
    AgentRun,
    { id: runId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  if (!run) return null
  return {
    id: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId,
    agentId: run.agentId,
    status: run.status,
    runtime: run.runtime ?? null,
    externalRunner: run.externalRunner ?? null,
    externalExpiresAt: run.externalExpiresAt ?? null,
    workflowInstanceId: run.workflowInstanceId ?? null,
    parentRunId: run.parentRunId ?? null,
  }
}
