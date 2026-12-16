import { randomUUID } from 'node:crypto'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

/**
 * Direct-DB seed helpers for the TC-AGENT-UX-P0-* specs.
 *
 * `process_instances` is a projection maintained by event subscribers — there is
 * deliberately no create API for it, so execution-detail UI assertions seed the
 * row directly (same dbFixtures precedent as agentPerfFixtures.ts, incl. its
 * DATABASE_URL caveat). `subject_title` stays null so the tenant-encryption
 * flush hook is never involved.
 */

export type AgentProcessSeed = {
  tenantId: string
  organizationId: string
  workflowInstanceId?: string
  status?: string
  subjectType?: string | null
  subjectLabel?: string | null
}

/** Inserts one `process_instances` projection row; returns its workflow instance id. */
export async function insertAgentProcessFixture(seed: AgentProcessSeed): Promise<string> {
  const id = randomUUID()
  const workflowInstanceId = seed.workflowInstanceId ?? randomUUID()
  const now = new Date()
  await withClient(async (client) => {
    await client.query(
      `insert into process_instances (
         id, tenant_id, organization_id, workflow_instance_id, status, subject_type, subject_label,
         run_count, pending_proposal_count, opened_at, last_activity_at, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, 1, 0, $8, $8, $8, $8)`,
      [
        id,
        seed.tenantId,
        seed.organizationId,
        workflowInstanceId,
        seed.status ?? 'running',
        seed.subjectType ?? 'deal',
        seed.subjectLabel ?? 'TC-AGENT-UX',
        now,
      ],
    )
  })
  return workflowInstanceId
}

export async function deleteAgentProcessesForOrganization(organizationId: string | null): Promise<void> {
  if (!organizationId) return
  await withClient(async (client) => {
    await client.query('delete from process_instances where organization_id = $1', [organizationId])
  })
}

export type AgentGuardrailCheckSeed = {
  tenantId: string
  organizationId: string
  agentRunId: string
  proposalId?: string | null
  phase?: 'input' | 'output'
  kind?: string
  result?: 'pass' | 'warn' | 'block'
  capability?: string
  guardrailSetVersion?: string
  evidence?: Record<string, unknown> | null
  ruleId?: string | null
  outcome?: string | null
  holdsAutoApproval?: boolean
  droppedCount?: number | null
  repairedCount?: number | null
  shadow?: boolean
}

/** Inserts guardrail-check rows for a run (feeds the trace inspector's Guardrails card); returns ids. */
export async function insertAgentGuardrailCheckFixtures(rows: AgentGuardrailCheckSeed[]): Promise<string[]> {
  const ids: string[] = []
  await withClient(async (client) => {
    for (const row of rows) {
      const id = randomUUID()
      ids.push(id)
      await client.query(
        `insert into agent_guardrail_checks (
           id, tenant_id, organization_id, agent_run_id, proposal_id,
           guardrail_set_version, capability, phase, kind, result, evidence,
           rule_id, outcome, holds_auto_approval, dropped_count, repaired_count, shadow, created_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, now())`,
        [
          id,
          row.tenantId,
          row.organizationId,
          row.agentRunId,
          row.proposalId ?? null,
          row.guardrailSetVersion ?? 'tc-uxc-006',
          row.capability ?? 'tc.smoke',
          row.phase ?? 'output',
          row.kind ?? 'pii',
          row.result ?? 'warn',
          row.evidence ? JSON.stringify(row.evidence) : null,
          row.ruleId ?? null,
          row.outcome ?? null,
          row.holdsAutoApproval ?? false,
          row.droppedCount ?? null,
          row.repairedCount ?? null,
          row.shadow ?? false,
        ],
      )
    }
  })
  return ids
}

export async function deleteAgentGuardrailChecksByIds(ids: string[]): Promise<void> {
  if (!ids.length) return
  await withClient(async (client) => {
    await client.query('delete from agent_guardrail_checks where id = any($1::uuid[])', [ids])
  })
}
