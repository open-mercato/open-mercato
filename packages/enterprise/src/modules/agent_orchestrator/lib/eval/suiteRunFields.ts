/**
 * Every `AgentEvalSuiteRun` column except the encrypted `summary` and
 * `mock_summary`. List, trend and compare reads select only these, so no row's
 * encrypted payload is fetched or decrypted just to show its metadata.
 */
export const SUITE_RUN_PLAIN_FIELDS = [
  'id',
  'tenantId',
  'organizationId',
  'agentDefinitionId',
  'releaseId',
  'trigger',
  'status',
  'outcome',
  'judgeMayGate',
  'repeatCount',
  'caseCount',
  'errorCount',
  'evalSetVersion',
  'passScore',
  'minPassScore',
  'scoreVariance',
  'safetyRegressions',
  'baselineSuiteRunId',
  'evalSetSnapshotId',
  'manifestHash',
  'agentVersion',
  'callSettings',
  'toolSummary',
  'modelMode',
  'triggeredBy',
  'startedAt',
  'finishedAt',
  'createdAt',
  'updatedAt',
] as const
