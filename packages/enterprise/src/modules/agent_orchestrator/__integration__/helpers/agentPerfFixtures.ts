import { randomUUID } from 'node:crypto'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import type { AgentRunSource } from '../../data/entities'

/**
 * Direct-DB seed helpers for the TC-AGENT-PERF-* specs.
 *
 * Agent runs and proposals are produced by the agent runtime (an AI round-trip)
 * and are NOT creatable through any public API — the same constraint documented
 * in TC-AGENT-TRACE-002. Deterministic ordering/pagination/metrics assertions
 * additionally need explicit `created_at` values, which no ingest path offers.
 * Rows are therefore inserted directly via `pg`, mirroring the established
 * dbFixtures precedent (TC-CRM-072). Both tables reference other records by
 * plain uuid columns (no FK constraints — module decoupling), so seeds are
 * self-contained.
 *
 * CAVEAT (same as every dbFixtures consumer): `withClient` resolves
 * DATABASE_URL from the environment or `apps/mercato/.env`, so these helpers
 * target the STANDARD integration environment's database. Against an ephemeral
 * app with its own database, export DATABASE_URL to match the app under test.
 */

export type AgentRunSeed = {
  tenantId: string
  organizationId: string
  agentId: string
  status?: 'running' | 'ok' | 'error' | 'cancelled'
  source?: AgentRunSource
  input?: unknown
  latencyMs?: number
  createdAt: Date
  /** Forensic completion timestamp (TC-AGENT-HONESTY-001); null/absent = not stamped. */
  completedAt?: Date | null
  costMinor?: number | null
  currency?: string | null
}

export type AgentProposalSeed = {
  tenantId: string
  organizationId: string
  agentId: string
  runId: string
  disposition?: 'pending' | 'auto_approved' | 'approved' | 'edited' | 'rejected'
  confidence?: number | null
  workflowInstanceId?: string | null
  stepId?: string | null
  /** Guardrail verdicts (`guard_results` jsonb) — drives the row risk chip + undo window. */
  guardResults?: Array<{ kind: string; result: 'pass' | 'warn' | 'block' }> | null
  /** Proposal payload (canonical `{actions,…}` for summary assertions); defaults to the seed marker. */
  payload?: unknown
  createdAt: Date
}

/**
 * A proposal the product could actually have produced.
 *
 * The runtime only ever persists the `{ options[] }` envelope, and `dispose`
 * REQUIRES `selectedOptionId` for an approve. A seed without `options` is
 * therefore a shape the runtime never writes and that nothing can approve: the Caseload has no option to name,
 * so it refuses the row before the request, and a hand-built request is refused
 * by the validator. Seeding the envelope is what makes these rows dispositionable.
 */
const SEED_PAYLOAD = JSON.stringify({
  options: [
    {
      id: 'primary',
      label: 'Proposal',
      actions: [{ type: 'seeded_action', payload: { seededBy: 'integration-fixture' } }],
      confidence: 0.9,
    },
  ],
  rationale: 'Seeded by an integration fixture',
})
const INSERT_CHUNK_SIZE = 50

/** Inserts agent_runs rows with explicit timestamps; returns the new ids (input order). */
export async function insertAgentRunFixtures(rows: AgentRunSeed[]): Promise<string[]> {
  const ids = rows.map(() => randomUUID())
  await withClient(async (client) => {
    for (let start = 0; start < rows.length; start += INSERT_CHUNK_SIZE) {
      const chunk = rows.slice(start, start + INSERT_CHUNK_SIZE)
      const tuples: string[] = []
      const params: unknown[] = []
      chunk.forEach((row, index) => {
        const base = params.length
        tuples.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12})`,
        )
        params.push(
          ids[start + index],
          row.tenantId,
          row.organizationId,
          row.agentId,
          row.status ?? 'ok',
          row.input !== undefined ? JSON.stringify(row.input) : SEED_PAYLOAD,
          row.createdAt,
          row.completedAt ?? null,
          row.source ?? 'runtime',
          row.latencyMs ?? null,
          row.costMinor ?? null,
          row.currency ?? null,
        )
      })
      await client.query(
        `insert into agent_runs (id, tenant_id, organization_id, agent_id, status, input, created_at, updated_at, completed_at, source, latency_ms, cost_minor, currency)
         values ${tuples.join(', ')}`,
        params,
      )
    }
  })
  return ids
}

/** Inserts agent_proposals rows with explicit timestamps; returns the new ids (input order). */
export async function insertAgentProposalFixtures(rows: AgentProposalSeed[]): Promise<string[]> {
  const ids = rows.map(() => randomUUID())
  await withClient(async (client) => {
    for (let start = 0; start < rows.length; start += INSERT_CHUNK_SIZE) {
      const chunk = rows.slice(start, start + INSERT_CHUNK_SIZE)
      const tuples: string[] = []
      const params: unknown[] = []
      chunk.forEach((row, index) => {
        const base = params.length
        tuples.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}::jsonb, $${base + 12}, $${base + 12})`,
        )
        params.push(
          ids[start + index],
          row.tenantId,
          row.organizationId,
          row.agentId,
          row.runId,
          row.payload !== undefined ? JSON.stringify(row.payload) : SEED_PAYLOAD,
          row.confidence ?? null,
          row.disposition ?? 'pending',
          row.workflowInstanceId ?? null,
          row.stepId ?? null,
          row.guardResults ? JSON.stringify(row.guardResults) : null,
          row.createdAt,
        )
      })
      await client.query(
        `insert into agent_proposals (id, tenant_id, organization_id, agent_id, run_id, payload, confidence, disposition, workflow_instance_id, step_id, guard_results, created_at, updated_at)
         values ${tuples.join(', ')}`,
        params,
      )
    }
  })
  return ids
}

/** Promoted run-level columns a spec may stamp on a seeded run. */
export type AgentRunColumnStamp = {
  invokerKind?: string | null
  invokerUserId?: string | null
  entryPoint?: string | null
  channel?: string | null
  correlationId?: string | null
  definitionHash?: string | null
  captureLevel?: string | null
  integrityOutcome?: string | null
  rawOutputKey?: string | null
}

const RUN_COLUMN_STAMP_COLUMNS: Record<keyof AgentRunColumnStamp, string> = {
  invokerKind: 'invoker_kind',
  invokerUserId: 'invoker_user_id',
  entryPoint: 'entry_point',
  channel: 'channel',
  correlationId: 'correlation_id',
  definitionHash: 'definition_hash',
  captureLevel: 'capture_level',
  integrityOutcome: 'integrity_outcome',
  rawOutputKey: 'raw_output_key',
}

/** Stamps promoted run-level columns on a seeded run (only the keys given). */
export async function stampAgentRunColumns(runId: string, stamp: AgentRunColumnStamp): Promise<void> {
  const entries = (Object.keys(stamp) as Array<keyof AgentRunColumnStamp>).filter((key) => stamp[key] !== undefined)
  if (entries.length === 0) return
  const assignments = entries.map((key, index) => `${RUN_COLUMN_STAMP_COLUMNS[key]} = $${index + 2}`)
  await withClient(async (client) => {
    await client.query(`update agent_runs set ${assignments.join(', ')} where id = $1`, [
      runId,
      ...entries.map((key) => stamp[key]),
    ])
  })
}

/** Hard-deletes seeded agent_runs rows by id (best-effort cleanup). */
export async function deleteAgentRunsByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from agent_runs where id = any($1::uuid[])', [ids])
  })
}

/** Hard-deletes runs produced by a real agent run together with their trace and proposal rows. */
export async function deleteAgentRunsWithTraceByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    for (const table of [
      'agent_tool_calls',
      'agent_spans',
      'agent_eval_results',
      'agent_guardrail_checks',
      'agent_context_bundles',
    ]) {
      await client.query(`delete from ${table} where agent_run_id = any($1::uuid[])`, [ids])
    }
    await client.query('delete from agent_proposals where run_id = any($1::uuid[])', [ids])
    await client.query('delete from agent_runs where id = any($1::uuid[])', [ids])
  })
}

/** Hard-deletes seeded agent_proposals rows by id (best-effort cleanup). */
export async function deleteAgentProposalsByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from agent_proposals where id = any($1::uuid[])', [ids])
  })
}

/** Hard-deletes agent_eval_cases rows by id (cleanup for add-to-evals specs — no delete API exists). */
export async function deleteAgentEvalCasesByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from agent_eval_cases where id = any($1::uuid[])', [ids])
  })
}

/**
 * Hard-deletes every agent_runs/agent_proposals row of a throwaway
 * organization — the blanket cleanup for specs that own a fresh org.
 */
export async function deleteAgentOrchestratorRowsForOrganization(
  organizationId: string | null,
): Promise<void> {
  if (!organizationId) return
  await withClient(async (client) => {
    await client.query('delete from agent_proposals where organization_id = $1', [organizationId])
    await client.query('delete from agent_runs where organization_id = $1', [organizationId])
  })
}

export type ProcessExecutionSeed = {
  tenantId: string
  organizationId: string
  processDefinitionId: string
  workflowInstanceId?: string | null
  /** The DERIVED projection vocabulary, not a ledger's own lifecycle. */
  status?: string
  triggeredBy?: Record<string, unknown>
  createdAt: Date
  completedAt?: Date | null
  failureReason?: string | null
}

/**
 * Inserts `process_instances` rows directly (no worker involved) — drives the
 * process list's last-execution column in TC-AGENT-UXC-002.
 *
 * These are PROJECTION rows: the seed sets the derived `status` the list renders
 * rather than transitioning any lifecycle, because the lifecycle owner is the
 * workflow instance and there is deliberately no second one to drive.
 */
export async function insertProcessExecutionFixtures(rows: ProcessExecutionSeed[]): Promise<string[]> {
  const ids = rows.map(() => randomUUID())
  await withClient(async (client) => {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      await client.query(
        `insert into process_instances
           (id, tenant_id, organization_id, process_definition_id, workflow_instance_id,
            input, triggered_by, status, opened_at, completed_at, failure_reason,
            last_activity_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $9, $9, $9)`,
        [
          ids[index],
          row.tenantId,
          row.organizationId,
          row.processDefinitionId,
          row.workflowInstanceId ?? null,
          SEED_PAYLOAD,
          JSON.stringify(row.triggeredBy ?? { kind: 'system', ref: 'integration-test' }),
          row.status ?? 'completed',
          row.createdAt,
          row.completedAt ?? null,
          row.failureReason ?? null,
        ],
      )
    }
  })
  return ids
}

/** Hard-deletes `process_instances` rows for the given process definitions (cleanup). */
export async function deleteProcessExecutionsByProcessDefinitionIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from process_instances where process_definition_id = any($1::uuid[])', [ids])
  })
}
