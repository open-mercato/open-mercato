/** @jest-environment node */
/**
 * Every GET route of this module is either exercised here against a database whose
 * content columns all carry a marker, or listed as content-free with the reason.
 * A new GET route fails the first test until somebody decides which one it is, and
 * a new text or JSON column counts as content until it is named as metadata here.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const MARKER = 'PLANTED-RUN-CONTENT'

const mockGetAuth = jest.fn()
const mockCreateContainer = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateContainer(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: ['22222222-2222-4222-8222-222222222222'],
    allowedIds: ['22222222-2222-4222-8222-222222222222'],
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.find(entity, where),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))
jest.mock('@open-mercato/shared/lib/encryption/readGate', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/readGate'),
  isEncryptedReadEnabled: () => false,
}))
jest.mock('../lib/trace/runHierarchy', () => ({
  ...jest.requireActual('../lib/trace/runHierarchy'),
  loadChildRunCountMap: jest.fn(async () => new Map()),
  loadRunHierarchy: jest.fn(async () => ({ parentRun: null, childRuns: [], workflowRuns: [] })),
}))
jest.mock('../lib/guardrails/integrity/reviewAcknowledgement', () => ({
  ...jest.requireActual('../lib/guardrails/integrity/reviewAcknowledgement'),
  loadRunReviewStatusMap: jest.fn(async () => new Map()),
}))
jest.mock('../lib/trace/otel/traceLink', () => ({ resolveRunOtelLink: jest.fn(async () => null) }))
jest.mock('../lib/identity/userDisplayNames', () => ({
  ...jest.requireActual('../lib/identity/userDisplayNames'),
  loadUserDisplayNames: jest.fn(async () => ({})),
}))
jest.mock('../lib/trace/capturePolicy', () => ({
  ...jest.requireActual('../lib/trace/capturePolicy'),
  readTraceCapturePolicy: jest.fn(async () => ({ policy: { retentionDays: 30 }, source: 'tenant', updatedAt: null })),
}))
jest.mock('../lib/trace/artifactStore', () => ({
  ...jest.requireActual('../lib/trace/artifactStore'),
  getArtifact: jest.fn(async () => ({ text: 'PLANTED-RUN-CONTENT' })),
  readArtifact: jest.fn(async () => ({ status: 'unavailable' })),
}))
jest.mock('../lib/runtime/artifactFileStore', () => ({
  ...jest.requireActual('../lib/runtime/artifactFileStore'),
  getArtifactBytes: jest.fn(async () => Buffer.from('PLANTED-RUN-CONTENT')),
}))
jest.mock('../lib/eval/evalSetAccess', () => ({
  ...jest.requireActual('../lib/eval/evalSetAccess'),
  hasEvalSetFeatures: jest.fn(async () => true),
}))

jest.setTimeout(120_000)

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const STARTER = '33333333-3333-4333-8333-333333333333'
const OTHER_USER = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const SECOND_RUN_ID = '55555555-5555-4555-8555-555555555556'
const CASE_ID = '66666666-6666-4666-8666-666666666666'
const SUITE_RUN_ID = '77777777-7777-4777-8777-777777777777'
const CASE_RUN_ID = '88888888-8888-4888-8888-888888888888'
const ARTIFACT_ID = '99999999-9999-4999-8999-999999999999'
const EXECUTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ASSERTION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PROCESS_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CORRECTION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const MODULE_ROOT = join(__dirname, '..')
const API_ROOT = join(MODULE_ROOT, 'api')

type Row = Record<string, unknown>
type SnapshotColumn = { type: string; nullable?: boolean }
type Snapshot = { tables: { name: string; columns: Record<string, SnapshotColumn> }[] }

const snapshot = JSON.parse(
  readFileSync(join(MODULE_ROOT, 'migrations', '.snapshot-open-mercato.json'), 'utf8'),
) as Snapshot

/** Text and JSON columns that describe how a run went, with a value of the right shape. */
const METADATA: Record<string, Row> = {
  agent_runs: {
    agent_id: 'deals.health_check',
    agent_type: 'propose',
    agent_version: '1',
    artifact_capture_failure_reason: null,
    capture_level: 'metadata',
    channel: 'api',
    correlation_id: 'correlation',
    cost_breakdown: null,
    cost_currency_code: null,
    currency: null,
    definition_hash: 'hash',
    entry_point: 'run_api',
    external_run_id: null,
    external_runner: null,
    integrity_outcome: null,
    invocation_id: null,
    invoker_kind: 'user',
    model: 'model-a',
    pricing_version_id: null,
    result_kind: 'proposal',
    runtime: 'native',
    source: 'runtime',
    status: 'error',
    step_id: null,
    usage_detail: null,
  },
  agent_spans: { external_span_id: null, kind: 'llm', name: 'chat', status: 'ok' },
  agent_tool_calls: { status: 'ok', tool_name: 'deals.get_deal' },
  agent_eval_results: { assertion_key: 'cites-evidence', severity: 'gate' },
  agent_context_bundles: { capability: 'deals.health_check', step_id: null, redaction_applied: null },
  agent_guardrail_checks: {
    capability: 'deals.health_check',
    guardrail_set_version: 'v1',
    kind: 'moderation',
    outcome: 'block',
    phase: 'output',
    result: 'block',
    rule_id: null,
  },
  agent_proposals: {
    agent_id: 'deals.health_check',
    auto_disposition_block: null,
    disposition: 'approved',
    disposition_rule: null,
    selected_option_id: null,
    source: 'runtime',
    step_id: null,
  },
  agent_run_artifacts: { mime_type: 'text/csv', source: 'write' },
  agent_run_reviews: { disposition: 'acknowledged' },
  agent_eval_cases: {
    agent_definition_id: 'deals.health_check',
    external_key: null,
    name: 'Case name',
    process_type: null,
    source_type: 'golden_run',
    status: 'approved',
  },
  agent_eval_case_runs: { currency: null, status: 'error' },
  agent_eval_suite_runs: {
    agent_definition_id: 'deals.health_check',
    agent_version: null,
    call_settings: null,
    eval_set_version: null,
    manifest_hash: null,
    mock_summary: null,
    model_mode: null,
    outcome: 'failed',
    safety_regressions: null,
    status: 'completed',
    summary: null,
    tool_summary: null,
    trigger: 'manual',
    triggered_by: OTHER_USER,
  },
  process_instances: {
    agent_ids: null,
    cost_currency_code: null,
    currency: null,
    current_stage: null,
    idempotency_key: null,
    milestones_reached: null,
    outcome_id: null,
    outcome_label: null,
    outcome_type: null,
    source_entity_type: null,
    status: 'failed',
    subject_currency: null,
    subject_facets: null,
    subject_id: null,
    subject_label: 'Case 1',
    subject_title: null,
    subject_type: null,
    triggered_by: { kind: 'manual', ref: STARTER },
    triggered_by_kind: 'manual',
    triggered_by_ref: STARTER,
    workflow_id: 'flow',
    workflow_version: '1',
  },
}

const toCamelCase = (column: string): string =>
  column.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase())

/** A row of `table` whose every text and JSON column outside METADATA carries the marker. */
function plantedRow(table: string, overrides: Row): Row {
  const columns = snapshot.tables.find((entry) => entry.name === table)?.columns
  if (!columns) throw new Error(`[internal] table ${table} is not in the migration snapshot`)
  const metadata = METADATA[table] ?? {}
  const row: Row = {}
  for (const [column, { type }] of Object.entries(columns)) {
    if (column in overrides) row[column] = overrides[column]
    else if (column in metadata) row[column] = metadata[column]
    else if (column === 'tenant_id') row[column] = TENANT
    else if (column === 'organization_id') row[column] = ORG
    else if (/^(created_at|updated_at|evaluated_at|started_at|finished_at|completed_at)$/.test(column)) {
      row[column] = new Date('2026-11-01T10:00:00.000Z')
    } else if (/^jsonb/.test(type)) row[column] = { text: MARKER }
    else if (/^(text|varchar|char)/.test(type)) row[column] = MARKER
    else if (type === 'boolean') row[column] = false
    else row[column] = null
  }
  return row
}

const ROWS: Record<string, Row[]> = {
  agent_runs: [
    plantedRow('agent_runs', { id: RUN_ID, invoker_user_id: STARTER, input_attachments: null }),
    plantedRow('agent_runs', {
      id: SECOND_RUN_ID,
      invoker_user_id: STARTER,
      input_attachments: null,
      output: { text: `${MARKER}-second` },
    }),
  ],
  agent_spans: [
    plantedRow('agent_spans', {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      agent_run_id: RUN_ID,
      sequence: 0,
      attributes: { 'gen_ai.request.model': 'model-a', 'vendor.note': MARKER },
    }),
  ],
  agent_tool_calls: [
    plantedRow('agent_tool_calls', { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc01', agent_run_id: RUN_ID }),
  ],
  agent_eval_results: [
    plantedRow('agent_eval_results', {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc02',
      agent_run_id: RUN_ID,
      eval_case_run_id: CASE_RUN_ID,
      assertion_id: ASSERTION_ID,
      passed: false,
      evidence: { feedback: MARKER, reason: MARKER },
    }),
  ],
  agent_context_bundles: [
    plantedRow('agent_context_bundles', {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc03',
      agent_run_id: RUN_ID,
      sources: [{ label: MARKER }],
      routed_sources: [{ label: MARKER }],
      pruned_sources: [{ label: MARKER }],
    }),
  ],
  agent_guardrail_checks: [
    plantedRow('agent_guardrail_checks', { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc04', agent_run_id: RUN_ID }),
  ],
  agent_proposals: [
    plantedRow('agent_proposals', { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc05', run_id: RUN_ID }),
  ],
  agent_run_artifacts: [
    plantedRow('agent_run_artifacts', { id: ARTIFACT_ID, run_id: RUN_ID, file_size: 10 }),
  ],
  agent_run_reviews: [
    plantedRow('agent_run_reviews', {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc06',
      agent_run_id: RUN_ID,
      reviewed_by: OTHER_USER,
      reviewed_at: new Date('2026-11-01T11:00:00.000Z'),
    }),
  ],
  agent_eval_cases: [
    plantedRow('agent_eval_cases', {
      id: CASE_ID,
      source_id: RUN_ID,
      assertions: [],
      mocks: {
        tools: [{ id: 'mock-1', tool: 'deals.get_deal', match: 'any', required: false, output: { text: MARKER } }],
      },
    }),
  ],
  agent_eval_case_runs: [
    plantedRow('agent_eval_case_runs', {
      id: CASE_RUN_ID,
      suite_run_id: SUITE_RUN_ID,
      eval_case_id: CASE_ID,
      agent_run_id: RUN_ID,
      trial_index: 0,
    }),
  ],
  agent_eval_suite_runs: [
    plantedRow('agent_eval_suite_runs', { id: SUITE_RUN_ID, repeat_count: 1, case_count: 1, error_count: 1 }),
  ],
  process_instances: [plantedRow('process_instances', { id: EXECUTION_ID, process_definition_id: null })],
  process_definitions: [
    {
      id: PROCESS_ID,
      tenant_id: TENANT,
      organization_id: ORG,
      goal: 'Resolve cases',
      kpis: [{ id: 'kpi-1', indicator: 'ai_resolution_rate', label: null, statistic: null, target: 0.8, warn_at: 0.7, warnAt: 0.7 }],
      value_model: null,
      milestones: null,
    },
  ],
  agent_corrections: [plantedRow('agent_corrections', { id: CORRECTION_ID, agent_run_id: RUN_ID })],
}

/** Cases of one process whose agents were always corrected, which puts its KPI off track. */
const CORRECTED_CASES: Row[] = Array.from({ length: 5 }, (_entry, index) => ({
  process_definition_id: PROCESS_ID,
  bucket: 'current',
  rn: index + 1,
  id: `case-${index}`,
  workflow_instance_id: `flow-${index}`,
  status: 'completed',
  created_at: new Date(),
  opened_at: new Date(),
  completed_at: new Date(),
  proposals: 1,
  approved_human: 0,
  auto_approved: 0,
  edited: 1,
  rejected: 0,
  pending: 0,
  corrections: 1,
}))

const TABLE_BY_ENTITY: Record<string, string> = {
  AgentRun: 'agent_runs',
  AgentSpan: 'agent_spans',
  AgentToolCall: 'agent_tool_calls',
  AgentEvalResult: 'agent_eval_results',
  AgentContextBundle: 'agent_context_bundles',
  AgentGuardrailCheck: 'agent_guardrail_checks',
  AgentProposal: 'agent_proposals',
  AgentRunArtifact: 'agent_run_artifacts',
  AgentRunReview: 'agent_run_reviews',
  AgentEvalCase: 'agent_eval_cases',
  AgentEvalCaseRun: 'agent_eval_case_runs',
  AgentEvalSuiteRun: 'agent_eval_suite_runs',
  ProcessInstance: 'process_instances',
  ProcessDefinition: 'process_definitions',
  AgentCorrection: 'agent_corrections',
}

const TABLE_BY_QUERY_ENTITY: Record<string, string> = {
  'agent_orchestrator:agent_run': 'agent_runs',
  'agent_orchestrator:agent_context_bundle': 'agent_context_bundles',
  'agent_orchestrator:agent_guardrail_check': 'agent_guardrail_checks',
  'agent_orchestrator:agent_proposal': 'agent_proposals',
  'agent_orchestrator:agent_eval_case': 'agent_eval_cases',
  'agent_orchestrator:process_instance': 'process_instances',
}

const toEntity = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).map(([column, value]) => [toCamelCase(column), value]))

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected === undefined || !(key in row)) return true
    if (expected && typeof expected === 'object') {
      const allowed = (expected as { $in?: unknown[] }).$in
      return Array.isArray(allowed) ? allowed.includes(row[key]) : true
    }
    return (row[key] ?? null) === expected
  })
}

const findRows = (entity: { name?: string }, where: Row): Row[] =>
  (ROWS[TABLE_BY_ENTITY[entity?.name ?? ''] ?? ''] ?? []).map(toEntity).filter((row) => matches(row, where ?? {}))

const em = {
  fork: () => em,
  find: async (entity: { name?: string }, where: Row) => findRows(entity, where),
  findOne: async (entity: { name?: string }, where: Row) => findRows(entity, where)[0] ?? null,
  getConnection: () => ({
    execute: async (sql: string) => {
      if (sql.includes('with ranked as')) return CORRECTED_CASES
      return sql.includes('from agent_corrections ac') && !sql.includes('with cases as') ? [{ id: CORRECTION_ID }] : []
    },
  }),
}

const queryEngine = {
  query: async (entityId: string, options: { fields?: string[] }) => {
    const rows = ROWS[TABLE_BY_QUERY_ENTITY[entityId] ?? '']
    if (!rows) throw new Error(`[internal] no planted rows for list entity ${entityId}`)
    const items = rows.map((row) =>
      options.fields?.length
        ? Object.fromEntries(options.fields.filter((field) => field in row).map((field) => [field, row[field]]))
        : { ...row },
    )
    return { items, total: items.length, page: 1, pageSize: 50 }
  },
}

type RouteParams = Record<string, string>
type RouteModule = {
  GET: (req: Request, ctx: { params: RouteParams | Promise<RouteParams>; auth: unknown }) => Promise<Response>
  metadata: { GET?: { requireFeatures?: string[] } }
}
type GuardedRoute = {
  load: () => Promise<unknown>
  params?: RouteParams
  /** The route reads its params without awaiting them, as the dispatcher passes them. */
  syncParams?: boolean
  queries?: string[]
  /** The route returns no content column to anybody, so there is nothing to show the starter. */
  contentFreeForAll?: boolean
  /** The route mixes the content of many runs, so starting one of them does not open it. */
  contentViewersOnly?: boolean
}

const OUTPUT_KEYS = ['output', 'raw_output', 'tool_request', 'tool_response'].map(
  (kind) => `?kind=${kind}&key=${MARKER}`,
)

const RUN_CONTENT_ROUTES: Record<string, GuardedRoute> = {
  'runs/route.ts': { load: () => import('../api/runs/route'), queries: ['', '?format=json&exportScope=full'] },
  'runs/[id]/route.ts': { load: () => import('../api/runs/[id]/route'), params: { id: RUN_ID } },
  'runs/[id]/artifact/route.ts': {
    load: () => import('../api/runs/[id]/artifact/route'),
    params: { id: RUN_ID },
    queries: OUTPUT_KEYS,
  },
  'runs/[id]/artifacts/route.ts': { load: () => import('../api/runs/[id]/artifacts/route'), params: { id: RUN_ID } },
  'runs/[id]/compare/route.ts': {
    load: () => import('../api/runs/[id]/compare/route'),
    params: { id: RUN_ID },
    queries: [`?with=${SECOND_RUN_ID}`],
  },
  'artifacts/file/[id]/route.ts': {
    load: () => import('../api/artifacts/file/[id]/route'),
    params: { id: ARTIFACT_ID },
  },
  'context-bundles/route.ts': { load: () => import('../api/context-bundles/route') },
  'guardrail-checks/route.ts': { load: () => import('../api/guardrail-checks/route') },
  'proposals/route.ts': { load: () => import('../api/proposals/route') },
  'processes/[id]/kpis/route.ts': {
    load: () => import('../api/processes/[id]/kpis/route'),
    params: { id: PROCESS_ID },
    syncParams: true,
    contentViewersOnly: true,
  },
  'executions/route.ts': { load: () => import('../api/executions/route') },
  'executions/[id]/route.ts': { load: () => import('../api/executions/[id]/route'), params: { id: EXECUTION_ID } },
  'eval-cases/route.ts': { load: () => import('../api/eval-cases/route'), contentFreeForAll: true },
  'eval-cases/[id]/route.ts': { load: () => import('../api/eval-cases/[id]/route'), params: { id: CASE_ID } },
  'eval-cases/export/route.ts': { load: () => import('../api/eval-cases/export/route') },
  'eval-sets/[version]/export/route.ts': {
    load: () => import('../api/eval-sets/[version]/export/route'),
    params: { version: 'current' },
    queries: ['?agentDefinitionId=deals.health_check'],
  },
  'eval-runs/[id]/route.ts': { load: () => import('../api/eval-runs/[id]/route'), params: { id: SUITE_RUN_ID } },
  'eval-runs/[id]/case-runs/[caseRunId]/results/route.ts': {
    load: () => import('../api/eval-runs/[id]/case-runs/[caseRunId]/results/route'),
    params: { id: SUITE_RUN_ID, caseRunId: CASE_RUN_ID },
  },
  'eval-runs/[id]/report/route.ts': {
    load: () => import('../api/eval-runs/[id]/report/route'),
    params: { id: SUITE_RUN_ID },
    queries: ['?includePayloads=true', '?includePayloads=true&format=md', '?format=junit'],
  },
}

const CONTENT_FREE_ROUTES: Record<string, string> = {
  'agent-definitions/route.ts': 'agent definitions',
  'agent-definitions/[agentId]/route.ts': 'agent definitions',
  'agent-definitions/catalog/route.ts': 'agent definitions',
  'agents/route.ts': 'agent registry',
  'agents/[id]/route.ts': 'agent registry',
  'agents/[id]/files/route.ts': 'files of the agent definition, not of a run',
  'agents/[id]/metrics/route.ts': 'aggregates',
  'audit/by-instigator/[humanUserId]/route.ts': 'audit entries: who, what command, which record id',
  'auto-approval/settings/route.ts': 'settings',
  'cost-stats/route.ts': 'aggregates',
  'eval-assertions/route.ts': 'authored assertion configuration',
  'eval-runs/route.ts': 'suite scores, status and cost',
  'eval-runs/compare/route.ts': 'pass rates and scores per case and assertion',
  'eval-runs/trend/route.ts': 'aggregates',
  'eval-scorers/route.ts': 'scorer catalog',
  'features/route.ts': 'feature names of the caller',
  'identity/well-known/route.ts': 'public issuer metadata',
  'metrics/agents/route.ts': 'aggregates',
  'metrics/overview/route.ts': 'aggregates',
  'otel-export/settings/route.ts': 'settings',
  'pricing/discrepancies/route.ts': 'model prices',
  'pricing/history/route.ts': 'model prices',
  'pricing/models/route.ts': 'model prices',
  'processes/route.ts': 'process definitions',
  'processes/[id]/route.ts': 'process definitions',
  'runs/[id]/actions/route.ts': 'audit entries: who, what command, which record id',
  'trace-capture/settings/route.ts': 'settings',
  'web-search/health/route.ts': 'provider status',
  'web-search/settings/route.ts': 'settings',
}

function listGetRoutes(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listGetRoutes(path)
    if (entry.name !== 'route.ts') return []
    const source = readFileSync(path, 'utf8')
    const exportsGet =
      /export\s+(async\s+)?(function|const|let)\s+GET\b/.test(source) ||
      /export\s+(const\s+)?\{[^}]*\bGET\b[^}]*\}/.test(source)
    return exportsGet ? [relative(API_ROOT, path).split(sep).join('/')] : []
  })
}

type Caller = { userId: string; features: string[] }

async function callRoute(route: GuardedRoute, query: string, caller: Caller): Promise<{ status: number; body: string }> {
  const routeModule = (await route.load()) as RouteModule
  const features = [...(routeModule.metadata.GET?.requireFeatures ?? []), ...caller.features]
  const services: Record<string, unknown> = {
    em,
    queryEngine,
    rbacService: {
      loadAcl: async () => ({ isSuperAdmin: false, features, organizations: null }),
      getGrantedFeatures: async () => features,
      userHasAllFeatures: async (_userId: string, required: string[]) =>
        required.every((feature) => features.includes(feature)),
    },
  }
  mockCreateContainer.mockResolvedValue({
    resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
      if (name in services) return services[name]
      if (options?.allowUnregistered) return undefined
      throw new Error(`[internal] ${name} is not registered in this test`)
    },
    hasRegistration: (name: string) => name in services,
  })
  const auth = { sub: caller.userId, userId: caller.userId, tenantId: TENANT, orgId: ORG, roles: [] }
  mockGetAuth.mockResolvedValue(auth)
  const response = await routeModule.GET(new Request(`http://localhost/api/agent_orchestrator/guard${query}`), {
    params: route.syncParams ? (route.params ?? {}) : Promise.resolve(route.params ?? {}),
    auth,
  })
  return { status: response.status, body: await response.text() }
}

const requests = Object.entries(RUN_CONTENT_ROUTES).flatMap(([path, route]) =>
  (route.queries ?? ['']).map((query) => ({ name: `${path}${query}`, route, query })),
)
const contentRequests = requests.filter((request) => !request.route.contentFreeForAll)
const starterRequests = contentRequests.filter((request) => !request.route.contentViewersOnly)

describe('run content on GET routes', () => {
  it('knows every GET route of the module', () => {
    const known = [...Object.keys(RUN_CONTENT_ROUTES), ...Object.keys(CONTENT_FREE_ROUTES)].sort()
    expect(listGetRoutes(API_ROOT).sort()).toEqual(known)
  })

  it.each(requests)('$name hides it from a trace.view holder who did not start the run', async ({ route, query }) => {
    const { status, body } = await callRoute(route, query, {
      userId: OTHER_USER,
      features: ['agent_orchestrator.trace.view'],
    })
    expect([200, 403]).toContain(status)
    expect(body).not.toContain(MARKER)
    if (status === 403) expect(JSON.parse(body)).toMatchObject({ code: 'run_content_forbidden' })
  })

  it.each(starterRequests)('$name shows it to the person who started the run', async ({ route, query }) => {
    const { status, body } = await callRoute(route, query, {
      userId: STARTER,
      features: ['agent_orchestrator.trace.view'],
    })
    expect(status).toBe(200)
    expect(body).toContain(MARKER)
  })

  it.each(contentRequests)('$name shows it to a trace.view_content holder', async ({ route, query }) => {
    const { status, body } = await callRoute(route, query, {
      userId: OTHER_USER,
      features: ['agent_orchestrator.trace.view', 'agent_orchestrator.trace.view_content'],
    })
    expect(status).toBe(200)
    expect(body).toContain(MARKER)
  })
})
