export const DEMO_EXTERNAL_RUN_ID_PREFIX = 'demo:'

export function buildDemoExternalRunId(runId: string): string {
  return `${DEMO_EXTERNAL_RUN_ID_PREFIX}${runId}`
}

/**
 * Deletes demo-seeded `agent_runs` and all dependent rows using the plaintext
 * `external_run_id` marker (`demo:<own UUID>`) rather than querying encrypted `input` JSONB.
 */
export async function cleanDemoSeedRows(
  connection: { execute: (sql: string, params?: unknown[]) => Promise<unknown> },
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const { tenantId, organizationId } = scope
  await connection.execute(
    `delete from agent_corrections
     where tenant_id = ? and organization_id = ?
       and agent_run_id in (
         select id from agent_runs
         where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)
       )`,
    [tenantId, organizationId, tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
  await connection.execute(
    `delete from agent_tool_calls
     where tenant_id = ? and organization_id = ?
       and agent_run_id in (
         select id from agent_runs
         where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)
       )`,
    [tenantId, organizationId, tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
  await connection.execute(
    `delete from agent_spans
     where tenant_id = ? and organization_id = ?
       and agent_run_id in (
         select id from agent_runs
         where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)
       )`,
    [tenantId, organizationId, tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
  await connection.execute(
    `delete from agent_proposals
     where tenant_id = ? and organization_id = ?
       and run_id in (
         select id from agent_runs
         where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)
       )`,
    [tenantId, organizationId, tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
  await connection.execute(
    `delete from process_instances
     where tenant_id = ? and organization_id = ?
       and workflow_instance_id in (
         select workflow_instance_id from agent_runs
         where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)
           and workflow_instance_id is not null
       )`,
    [tenantId, organizationId, tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
  await connection.execute(
    `delete from agent_runs
     where tenant_id = ? and organization_id = ? and external_run_id = concat(?::text, id::text)`,
    [tenantId, organizationId, DEMO_EXTERNAL_RUN_ID_PREFIX],
  )
}
