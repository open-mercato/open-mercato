import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    // Agent run input/output carry the operator prompt and the model's full
    // response, and error_message can quote model output or prompt context —
    // all PII-bearing. Encrypted at rest; the query engine auto-decrypts on
    // indexed reads, raw em.find reads use findWithDecryption.
    entityId: 'agent_orchestrator:agent_run',
    fields: [
      { field: 'input' },
      { field: 'input_attachments' },
      { field: 'output' },
      { field: 'error_message' },
    ],
  },
  {
    // Proposal payload is the agent's drafted action (e.g. an email body, a
    // deal-stage change) — sensitive customer data. The disposition reason is
    // the operator's free text, the same value stored as agent_correction.reason.
    entityId: 'agent_orchestrator:agent_proposal',
    fields: [
      { field: 'payload' },
      { field: 'disposition_reason' },
    ],
  },
  {
    // Human corrections copy the agent's proposed value, the operator's edited
    // value, and free-text oversight reasoning — all carry customer/operator PII.
    entityId: 'agent_orchestrator:agent_correction',
    fields: [
      { field: 'proposed_value' },
      { field: 'corrected_value' },
      { field: 'reason' },
    ],
  },
  {
    // Eval-case input/expected are promoted from corrections and golden runs,
    // so they inherit the same PII as the run/proposal they were drafted from.
    entityId: 'agent_orchestrator:agent_eval_case',
    fields: [
      { field: 'input' },
      { field: 'expected' },
      { field: 'mocks' },
    ],
  },
  {
    // A replay failure message can quote model output verbatim.
    entityId: 'agent_orchestrator:agent_eval_case_run',
    fields: [{ field: 'error_message' }],
  },
  {
    // Where the excerpts ACTUALLY live: scorer evidence carries extracted output
    // values, tool-call arguments, field-level diffs, and the judge's free-text
    // reasoning ABOUT the decrypted output. This is the column that needed the
    // protection the suite-summary entry below was mistakenly credited with.
    entityId: 'agent_orchestrator:agent_eval_result',
    fields: [{ field: 'evidence' }],
  },
  {
    // Aggregate counters today, but it is the natural home for per-assertion
    // excerpts and sits alongside encrypted siblings — kept encrypted so adding
    // one later cannot silently expose it.
    // `mock_summary` names the mocked tools, mock ids and the argument keys of
    // unmatched tool calls, which can echo case input.
    entityId: 'agent_orchestrator:agent_eval_suite_run',
    fields: [{ field: 'summary' }, { field: 'mock_summary' }],
  },
  {
    // A frozen eval-set manifest is a full copy of the agent's approved cases:
    // the same input/expected PII `agent_eval_case` encrypts.
    entityId: 'agent_orchestrator:agent_eval_set_snapshot',
    fields: [{ field: 'manifest' }],
  },
  {
    // Tool-call request/response summaries are redacted but still echo tool
    // arguments and results, and error_message can quote failed tool payloads.
    entityId: 'agent_orchestrator:agent_tool_call',
    fields: [
      { field: 'request_summary' },
      { field: 'response_summary' },
      { field: 'error_message' },
    ],
  },
  {
    // A process definition's default input mirrors agent_run.input's treatment
    // — it is literally the template for that input, so it inherits the same
    // PII risk. `entityId` is a PLAIN STRING nothing type-checks: it MUST move
    // with any entity rename, or these columns silently start persisting in
    // plaintext while existing rows become undecryptable. Guarded by
    // __tests__/encryption-map-entity-ids.test.ts.
    entityId: 'agent_orchestrator:process_definition',
    fields: [
      { field: 'input_defaults' },
    ],
  },
  {
    // The execution read model carries the resolved start input, the failure
    // reason (which may echo part of a malformed input back on validation
    // failure), and the free-text person-readable subject title (e.g.
    // "High-value case — settlement adjudication"). `subject_facets` holds the
    // free-form display extras (subject party, owner label), so it is encrypted
    // too and the KPI raw-SQL read decrypts it per row. The filter-driving
    // subject columns (subject_type/value/fraud) stay deliberate plaintext typed
    // columns because they must be SQL-queryable. Same unchecked-string hazard
    // as the definition entry above.
    entityId: 'agent_orchestrator:process_instance',
    fields: [
      { field: 'input' },
      { field: 'failure_reason' },
      { field: 'subject_title' },
      { field: 'subject_facets' },
    ],
  },
  {
    // Agent-produced artifact caption is free text the model authored about the
    // file — it can quote customer data pulled into the run. The file bytes are
    // encrypted separately in storage-s3; this covers the DB-resident metadata.
    entityId: 'agent_orchestrator:agent_run_artifact',
    fields: [
      { field: 'caption' },
    ],
  },
  {
    // Human review acknowledgements carry optional free-text reviewer notes
    // about a trace run, which may reference customer/case details.
    entityId: 'agent_orchestrator:agent_run_review',
    fields: [
      { field: 'note' },
    ],
  },
  {
    // UI-defined agent definitions store authored system prompts and sample
    // Playground payloads, both sensitive organization/authoring content.
    entityId: 'agent_orchestrator:agent_definition',
    fields: [
      { field: 'instructions' },
      { field: 'sample_input' },
    ],
  },
]

export default defaultEncryptionMaps
