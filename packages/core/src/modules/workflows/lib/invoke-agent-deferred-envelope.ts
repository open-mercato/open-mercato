/**
 * The deferred INVOKE_AGENT envelope: a reserved, versioned key on the step
 * attempt's `output_data` that carries what a later completion needs to finish
 * a step whose agent runs on an external runtime. It exists only while the
 * attempt waits for that outcome and never leaves the server.
 *
 * Every write here is a single conditional statement on its own connection, so
 * it commits on its own and two concurrent writers can never both win.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { WorkflowActivityJobInvokeAgent } from './activity-queue-types'

export const DEFERRED_INVOKE_AGENT_KEY = 'deferredInvokeAgent'
export const DEFERRED_INVOKE_AGENT_ENVELOPE_VERSION = 1
export const EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE = 'external_runtime_not_deferrable'

export type DeferredInvokeAgentState = 'invoking' | 'pending'

export type DeferredInvokeAgentJob = Omit<WorkflowActivityJobInvokeAgent, 'input'>

export type DeferredInvokeAgentEnvelope = {
  version: typeof DEFERRED_INVOKE_AGENT_ENVELOPE_VERSION
  state: DeferredInvokeAgentState
  runId?: string
  expiresAt?: string
  job: DeferredInvokeAgentJob
}

export type DeferredAgentSummary = { state: DeferredInvokeAgentState; runId: string | null }

export type StepAttemptScope = {
  stepInstanceId: string
  tenantId: string
  organizationId: string
}

type SqlConnectionLike = {
  execute: (sql: string, params?: unknown[], method?: 'all' | 'get' | 'run', ctx?: unknown) => Promise<unknown>
}

type SqlCapableEntityManager = EntityManager & {
  getConnection?: () => SqlConnectionLike
  getTransactionContext?: () => unknown
}

const RESOLVED_ATTEMPT_STATUSES_SQL = `('COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED')`

export class ExternalRuntimeNotDeferrableError extends Error {
  readonly code = EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE

  constructor() {
    super(`[internal] ${EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE}: this INVOKE_AGENT path cannot wait for a deferred outcome`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether this entity manager can issue the envelope's conditional SQL. The
 * worker only offers deferral when it can durably record the envelope first.
 */
export function canRecordDeferredEnvelope(em: EntityManager): boolean {
  return typeof (em as SqlCapableEntityManager).getConnection === 'function'
}

async function runReturningIds(
  em: EntityManager,
  sql: string,
  params: unknown[],
  options: { inTransaction?: boolean } = {},
): Promise<number> {
  const scopedEm = em as SqlCapableEntityManager
  if (typeof scopedEm.getConnection !== 'function') return 0
  const ctx = options.inTransaction && typeof scopedEm.getTransactionContext === 'function'
    ? scopedEm.getTransactionContext()
    : undefined
  const rows = await scopedEm.getConnection().execute(sql, params, 'all', ctx)
  return Array.isArray(rows) ? rows.length : 0
}

export function buildDeferredInvokeAgentJob(payload: WorkflowActivityJobInvokeAgent): DeferredInvokeAgentJob {
  const { input: _input, ...job } = payload
  return job
}

/**
 * Record the `invoking` envelope before the bridge is called. Returns false when
 * the attempt already resolved, in which case the agent must not run.
 */
export async function writeInvokingEnvelope(
  em: EntityManager,
  payload: WorkflowActivityJobInvokeAgent,
): Promise<boolean> {
  const envelope: DeferredInvokeAgentEnvelope = {
    version: DEFERRED_INVOKE_AGENT_ENVELOPE_VERSION,
    state: 'invoking',
    job: buildDeferredInvokeAgentJob(payload),
  }
  const updated = await runReturningIds(
    em,
    `update step_instances
        set output_data = coalesce(output_data, '{}'::jsonb) || jsonb_build_object('${DEFERRED_INVOKE_AGENT_KEY}', ?::jsonb),
            updated_at = now()
      where id = ? and workflow_instance_id = ? and tenant_id = ? and organization_id = ?
        and status not in ${RESOLVED_ATTEMPT_STATUSES_SQL}
      returning id`,
    [JSON.stringify(envelope), payload.stepInstanceId, payload.workflowInstanceId, payload.tenantId, payload.organizationId],
  )
  return updated > 0
}

/**
 * Move a still-present envelope to `pending` with the run id. Matches nothing —
 * and returns false — when a completion already resolved the attempt.
 */
export async function markEnvelopePending(
  em: EntityManager,
  scope: StepAttemptScope,
  pending: { runId: string; expiresAt?: string },
): Promise<boolean> {
  const patch = {
    state: 'pending' as const,
    runId: pending.runId,
    ...(pending.expiresAt ? { expiresAt: pending.expiresAt } : {}),
  }
  const updated = await runReturningIds(
    em,
    `update step_instances
        set output_data = jsonb_set(output_data, '{${DEFERRED_INVOKE_AGENT_KEY}}', (output_data -> '${DEFERRED_INVOKE_AGENT_KEY}') || ?::jsonb),
            updated_at = now()
      where id = ? and tenant_id = ? and organization_id = ?
        and jsonb_exists(output_data, '${DEFERRED_INVOKE_AGENT_KEY}')
      returning id`,
    [JSON.stringify(patch), scope.stepInstanceId, scope.tenantId, scope.organizationId],
  )
  return updated > 0
}

/**
 * Remove the envelope. With `runId`, only an envelope whose run id is absent or
 * equal is removed, which is the completion service's claim; without it, any
 * envelope is removed. Returns whether this call removed it.
 */
export async function removeEnvelope(
  em: EntityManager,
  scope: StepAttemptScope,
  options: { runId?: string; inTransaction?: boolean } = {},
): Promise<boolean> {
  const params: unknown[] = [scope.stepInstanceId, scope.tenantId, scope.organizationId]
  let runIdClause = ''
  if (options.runId !== undefined) {
    runIdClause = ` and (output_data #>> '{${DEFERRED_INVOKE_AGENT_KEY},runId}' is null
                         or output_data #>> '{${DEFERRED_INVOKE_AGENT_KEY},runId}' = ?)`
    params.push(options.runId)
  }
  const updated = await runReturningIds(
    em,
    `update step_instances
        set output_data = nullif(output_data - '${DEFERRED_INVOKE_AGENT_KEY}', '{}'::jsonb),
            updated_at = now()
      where id = ? and tenant_id = ? and organization_id = ?
        and jsonb_exists(output_data, '${DEFERRED_INVOKE_AGENT_KEY}')${runIdClause}
      returning id`,
    params,
    { inTransaction: options.inTransaction },
  )
  return updated > 0
}

/**
 * Put a claimed envelope back after the completion could not apply its outcome,
 * so the orchestrator's retry can claim it again. Matches nothing when the
 * attempt resolved in the meantime or another envelope is already present.
 */
export async function restoreEnvelope(
  em: EntityManager,
  scope: StepAttemptScope,
  envelope: DeferredInvokeAgentEnvelope,
): Promise<boolean> {
  const updated = await runReturningIds(
    em,
    `update step_instances
        set output_data = coalesce(output_data, '{}'::jsonb) || jsonb_build_object('${DEFERRED_INVOKE_AGENT_KEY}', ?::jsonb),
            updated_at = now()
      where id = ? and tenant_id = ? and organization_id = ?
        and status not in ${RESOLVED_ATTEMPT_STATUSES_SQL}
        and not jsonb_exists(coalesce(output_data, '{}'::jsonb), '${DEFERRED_INVOKE_AGENT_KEY}')
      returning id`,
    [JSON.stringify(envelope), scope.stepInstanceId, scope.tenantId, scope.organizationId],
  )
  return updated > 0
}

export function readDeferredEnvelope(outputData: unknown): DeferredInvokeAgentEnvelope | null {
  if (!isRecord(outputData)) return null
  const raw = outputData[DEFERRED_INVOKE_AGENT_KEY]
  if (!isRecord(raw)) return null
  if (raw.version !== DEFERRED_INVOKE_AGENT_ENVELOPE_VERSION) return null
  if (raw.state !== 'invoking' && raw.state !== 'pending') return null
  if (!isRecord(raw.job)) return null
  const job = raw.job as DeferredInvokeAgentJob
  if (job.kind !== 'invoke_agent' || typeof job.stepInstanceId !== 'string' || typeof job.agentId !== 'string') return null
  return {
    version: DEFERRED_INVOKE_AGENT_ENVELOPE_VERSION,
    state: raw.state,
    ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
    ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {}),
    job,
  }
}

/** Drop the reserved key from an `output_data` value, keeping every other key. */
export function stripDeferredEnvelope<T>(outputData: T): T | Record<string, unknown> | null {
  if (!isRecord(outputData) || !(DEFERRED_INVOKE_AGENT_KEY in outputData)) return outputData
  const { [DEFERRED_INVOKE_AGENT_KEY]: _envelope, ...rest } = outputData
  return Object.keys(rest).length > 0 ? rest : null
}

/** The redacted view the steps API serves instead of the envelope. */
export function summarizeDeferredEnvelope(outputData: unknown): DeferredAgentSummary | null {
  if (!isRecord(outputData)) return null
  const raw = outputData[DEFERRED_INVOKE_AGENT_KEY]
  if (!isRecord(raw)) return null
  if (raw.state !== 'invoking' && raw.state !== 'pending') return null
  return { state: raw.state, runId: typeof raw.runId === 'string' ? raw.runId : null }
}
