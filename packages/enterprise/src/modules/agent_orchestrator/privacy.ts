import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'agent_orchestrator.runs',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Trace content has a separate tenant-configured expiry. The controller sets retention for run and trace records, including scoped judge-cost Money snapshots and encrypted eval-case tool mocks. Subject-linked cases and their frozen mocks are erased with their source process; manual and imported cases remain controller-managed.',
      },
      subjectKinds: ['customers:person'],
      tables: [
        'process_instances',
        'agent_runs',
        'agent_spans',
        'agent_tool_calls',
        'agent_context_bundles',
        'agent_guardrail_checks',
        'agent_proposals',
        'agent_corrections',
        'agent_run_reviews',
        'agent_run_artifacts',
        'agent_eval_cases',
        'agent_eval_case_runs',
        'agent_eval_results',
        'agent_eval_set_snapshots',
      ],
      handler: 'agentOrchestratorPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 40,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase', 'retention'],
      derivedStores: ['agent-run-artifacts', 'agent-trace-artifacts', 'agent-trace-content'],
      identifierKinds: ['person_id'],
    },
    {
      id: 'agent_orchestrator.delegations',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller manages grant validity, revocation and retention of delegation records.',
      },
      subjectKinds: ['auth:user'],
      tables: ['agent_delegation_grants'],
      handler: 'agentDelegationsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
    {
      id: 'agent_orchestrator.agent_definitions',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Organization-owned agent definitions retained until archived/deleted by tenant admins; user attribution is anonymized on user erasure.',
      },
      subjectKinds: ['auth:user'],
      tables: ['agent_definitions'],
      handler: 'agentDefinitionsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 55,
      supportedEraseModes: ['anonymize'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
  ],
  exemptTables: {
    agent_principals: {
      reason: 'Agent service accounts, not natural persons; user_id identifies a protected non-human principal.',
    },
    agent_settings: {
      reason: 'Agent UI configuration metadata (icons and tags); no personal data.',
    },
    agent_guardrail_sets: {
      reason: 'Versioned guardrail rule definitions; no personal data.',
    },
    agent_eval_assertions: {
      reason: 'Evaluation assertion rule definitions; no personal data.',
    },
    process_definitions: {
      reason: 'Workflow process definition templates; created_by is a staff reference with no subject personal data.',
    },
    agent_eval_suite_runs: {
      reason: 'Aggregate evaluation suite statistics; triggered_by is a staff reference with no per-person content.',
    },
    agent_metric_rollups: {
      reason: 'Aggregated agent performance metrics with no per-person content.',
    },
    agent_model_price_schedules: {
      reason: 'Model price catalog versions (provider, model, per-meter rates, effective dates, notes); global or tenant-scoped pricing configuration with no subject personal data.',
    },
    agent_pricing_discrepancies: {
      reason: 'Instance-wide price-source disagreement ledger (provider, model, meter, compared rates); resolved_by is a staff audit reference. No subject personal data.',
    },
    agent_pricing_discrepancy_reviews: {
      reason: 'Per-organization accept/dismiss decision on a price discrepancy; resolved_by is a staff audit reference retained with the pricing history. No subject personal data.',
    },
    agent_pricing_watched_models: {
      reason: 'Per-organization list of tracked provider/model ids; configuration only, no personal data.',
    },
    agent_trace_content_retention_cursors: {
      reason: 'Per-organization position (row id and timestamp) of the trace content retention sweep; operational state, no personal data.',
    },
    agent_trace_exports: {
      reason: 'Per-run OTel export outcome ledger (status, error code, destination kind, attempt count); no trace content and no personal data.',
    },
  },
  tenantPurge: {
    agent_pricing_discrepancies: { kind: 'global', reason: 'Instance-wide model price discrepancy ledger with no tenant ownership.' },
  },
}

export default privacy
