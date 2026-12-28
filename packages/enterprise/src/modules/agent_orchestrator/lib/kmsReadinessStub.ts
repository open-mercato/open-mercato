import type { KmsReadinessScanEvent, KmsReadinessSource, KmsReadinessSourceContext } from '@open-mercato/shared/lib/encryption/kmsReadiness'

const ARTIFACT_REFERENCE_PROBES: ReadonlyArray<{ store: string; sql: string; scopedSql: string }> = [
  {
    store: 'public.agent_runs.output_artifact_key',
    sql: 'SELECT 1 FROM "public"."agent_runs" WHERE "output_artifact_key" IS NOT NULL LIMIT 1',
    scopedSql: 'SELECT 1 FROM "public"."agent_runs" WHERE "tenant_id" = ? AND "output_artifact_key" IS NOT NULL LIMIT 1',
  },
  {
    store: 'public.agent_tool_calls.request_artifact_key',
    sql: 'SELECT 1 FROM "public"."agent_tool_calls" WHERE "request_artifact_key" IS NOT NULL LIMIT 1',
    scopedSql: 'SELECT 1 FROM "public"."agent_tool_calls" WHERE "tenant_id" = ? AND "request_artifact_key" IS NOT NULL LIMIT 1',
  },
  {
    store: 'public.agent_tool_calls.response_artifact_key',
    sql: 'SELECT 1 FROM "public"."agent_tool_calls" WHERE "response_artifact_key" IS NOT NULL LIMIT 1',
    scopedSql: 'SELECT 1 FROM "public"."agent_tool_calls" WHERE "tenant_id" = ? AND "response_artifact_key" IS NOT NULL LIMIT 1',
  },
  {
    store: 'public.agent_context_bundles.payload_ref',
    sql: 'SELECT 1 FROM "public"."agent_context_bundles" WHERE "payload_ref" IS NOT NULL LIMIT 1',
    scopedSql: 'SELECT 1 FROM "public"."agent_context_bundles" WHERE "tenant_id" = ? AND "payload_ref" IS NOT NULL LIMIT 1',
  },
  {
    store: 'public.agent_run_artifacts.storage_key',
    sql: 'SELECT 1 FROM "public"."agent_run_artifacts" WHERE "storage_key" IS NOT NULL LIMIT 1',
    scopedSql: 'SELECT 1 FROM "public"."agent_run_artifacts" WHERE "tenant_id" = ? AND "storage_key" IS NOT NULL LIMIT 1',
  },
  {
    store: 'public.agent_spans.attributes (om.content.*)',
    sql: `SELECT 1 FROM "public"."agent_spans" WHERE "attributes"->>'om.content.request.key' IS NOT NULL OR "attributes"->>'om.content.response.key' IS NOT NULL LIMIT 1`,
    scopedSql: `SELECT 1 FROM "public"."agent_spans" WHERE "tenant_id" = ? AND ("attributes"->>'om.content.request.key' IS NOT NULL OR "attributes"->>'om.content.response.key' IS NOT NULL) LIMIT 1`,
  },
  {
    store: 'public.agent_guardrail_checks.evidence.rawOutput.key',
    sql: `SELECT 1 FROM "public"."agent_guardrail_checks" WHERE "evidence"->'rawOutput'->>'key' IS NOT NULL LIMIT 1`,
    scopedSql: `SELECT 1 FROM "public"."agent_guardrail_checks" WHERE "tenant_id" = ? AND "evidence"->'rawOutput'->>'key' IS NOT NULL LIMIT 1`,
  },
  {
    store: 'public.agent_spans.attributes (om.integrity.raw_output_key)',
    sql: `SELECT 1 FROM "public"."agent_spans" WHERE "attributes"->>'om.integrity.raw_output_key' IS NOT NULL LIMIT 1`,
    scopedSql: `SELECT 1 FROM "public"."agent_spans" WHERE "tenant_id" = ? AND "attributes"->>'om.integrity.raw_output_key' IS NOT NULL LIMIT 1`,
  },
]

/**
 * Phase-1 fail-closed KMS readiness source for `agent_orchestrator`.
 *
 * The 6 artifact tables are owned by MikroORM entity metadata, so the unowned-table check alone
 * would miss off-database object-storage payloads. Until Phase 2 inspects S3 objects directly,
 * emit `incomplete` whenever any artifact reference exists.
 */
export function createAgentOrchestratorKmsReadinessStub(): KmsReadinessSource {
  return {
    id: 'agent_orchestrator',
    ownsTables: [
      'public.agent_runs',
      'public.agent_tool_calls',
      'public.agent_context_bundles',
      'public.agent_run_artifacts',
      'public.agent_spans',
      'public.agent_guardrail_checks',
    ],
    async *scan(ctx: KmsReadinessSourceContext): AsyncIterable<KmsReadinessScanEvent> {
      for (const probe of ARTIFACT_REFERENCE_PROBES) {
        const sql = ctx.tenantId ? probe.scopedSql : probe.sql
        const params = ctx.tenantId ? [ctx.tenantId] : []
        const rows = await ctx.query(sql, params)
        if (rows.length > 0) {
          yield {
            kind: 'incomplete',
            store: probe.store,
            reason: 'Phase 2 agent artifact inspection not yet implemented',
          }
        }
      }
    },
  }
}
