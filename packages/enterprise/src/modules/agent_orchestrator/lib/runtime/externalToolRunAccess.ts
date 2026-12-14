import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentRun } from '../../data/entities'

/**
 * Run status of an external-runtime run that is parked while the provider
 * (e.g. a live voice conversation) is running. Only runs in this status accept
 * external tool calls.
 */
export const AGENT_RUN_WAITING_EXTERNAL_STATUS = 'waiting_external'

export type ExternalToolRunScope = { tenantId: string; organizationId: string }

export type ExternalToolRun = {
  id: string
  tenantId: string
  organizationId: string
  agentId: string
  status: string
  runtime: string | null
  workflowInstanceId: string | null
  parentRunId: string | null
}

export function isExternalToolRunCallable(run: Pick<ExternalToolRun, 'status'>): boolean {
  return run.status === AGENT_RUN_WAITING_EXTERNAL_STATUS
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
    status: String(run.status),
    runtime: run.runtime ?? null,
    workflowInstanceId: run.workflowInstanceId ?? null,
    parentRunId: run.parentRunId ?? null,
  }
}
