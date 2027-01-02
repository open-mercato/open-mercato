/** @jest-environment node */
import { GET, responseSchema } from '../api/runs/[id]/compare/route'
import { ARTIFACT_REFS, type ArtifactReadResult } from '../lib/trace/artifactStore'
import { TRACE_CONTENT_ACCESS_RESOURCE_KIND } from '../lib/trace/contentArtifactAccess'
import { AgentGuardrailCheck, AgentRun, AgentSpan, AgentToolCall } from '../data/entities'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: null, filterIds: null, allowedIds: null, tenantId: null })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

const readArtifactMock = jest.fn<Promise<ArtifactReadResult>, unknown[]>()
jest.mock('../lib/trace/artifactStore', () => {
  const actual = jest.requireActual('../lib/trace/artifactStore')
  return { ...actual, readArtifact: (...args: unknown[]) => readArtifactMock(...args) }
})

const readPolicyMock = jest.fn()
jest.mock('../lib/trace/capturePolicy', () => {
  const actual = jest.requireActual('../lib/trace/capturePolicy')
  return { ...actual, readTraceCapturePolicy: (...args: unknown[]) => readPolicyMock(...args) }
})

const reportErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '44444444-4444-4444-8444-444444444444'
const LEFT_RUN_ID = '33333333-3333-4333-8333-333333333333'
const RIGHT_RUN_ID = '66666666-6666-4666-8666-666666666666'
const FOREIGN_RUN_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const DAY_MS = 24 * 60 * 60 * 1000

function contentKey(name: string, ageDays = 1): string {
  const epochMs = Date.now() - ageDays * DAY_MS
  return `agent-trace-content/org_${ORG}/tenant_${TENANT}/${epochMs}_abcdef123456_${name}.json`
}

const LEFT_REQ_KEY = contentKey('left-request')
const RIGHT_REQ_KEY = contentKey('right-request')
const LEFT_RES_KEY = contentKey('left-response')
const RIGHT_RES_KEY = contentKey('right-response')
const LEFT_OUTPUT_KEY = `agent-trace-artifacts/org_${ORG}/tenant_${TENANT}/output-left.json`

type RunRow = {
  id: string
  tenantId: string
  organizationId: string
  agentId: string
  status: string
  model: string
  latencyMs?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  costMinor?: number | null
  currency?: string | null
  output?: unknown
  outputArtifactKey?: string | null
  definitionHash?: string | null
  invokerKind?: string
  invokerUserId?: string
}

const DEFAULT_RUNS: RunRow[] = [
  {
    id: LEFT_RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'agent.a',
    status: 'completed',
    model: 'gpt-a',
    latencyMs: 900,
    inputTokens: 150,
    outputTokens: 60,
    costMinor: 3,
    currency: 'USD',
    output: { answer: 'Left answer', score: 0.9 },
    outputArtifactKey: null,
    definitionHash: 'hash-1',
    invokerKind: 'user',
    invokerUserId: USER_ID,
  },
  {
    id: RIGHT_RUN_ID,
    tenantId: TENANT,
    organizationId: ORG,
    agentId: 'agent.a',
    status: 'completed',
    model: 'gpt-a',
    latencyMs: 600,
    inputTokens: 100,
    outputTokens: 40,
    costMinor: 2,
    currency: 'USD',
    output: { answer: 'Right answer', score: 0.9 },
    outputArtifactKey: null,
    definitionHash: 'hash-2',
    invokerKind: 'user',
    invokerUserId: USER_ID,
  },
  {
    id: FOREIGN_RUN_ID,
    tenantId: TENANT,
    organizationId: OTHER_ORG,
    agentId: 'agent.a',
    status: 'completed',
    model: 'gpt-a',
  },
]

let RUNS: RunRow[] = DEFAULT_RUNS.map((row) => ({ ...row }))

function manifestSpan(runId: string, toolsSha256: string) {
  return {
    id: `${runId}-manifest`,
    name: 'run.manifest',
    kind: 'system',
    sequence: 0,
    attributes: { 'om.agent.id': 'agent.a', 'om.tools.sha256': toolsSha256 },
  }
}

function llmSpan(runId: string, sequence: number, attributes: Record<string, unknown>) {
  return { id: `${runId}-llm-${sequence}`, name: 'llm.call', kind: 'llm', sequence, attributes }
}

const DEFAULT_SPANS: Record<string, unknown[]> = {
  [LEFT_RUN_ID]: [
    manifestSpan(LEFT_RUN_ID, 'hash-1'),
    llmSpan(LEFT_RUN_ID, 1, {
      'gen_ai.request.temperature': 0.2,
      'gen_ai.usage.cache_read.input_tokens': 40,
      'gen_ai.usage.reasoning.output_tokens': 12,
      'om.cost.micros': 30_000,
      'om.cost.currency': 'USD',
      'om.content.request.key': LEFT_REQ_KEY,
      'om.content.response.key': LEFT_RES_KEY,
    }),
    llmSpan(LEFT_RUN_ID, 2, { 'gen_ai.request.temperature': 0.2 }),
  ],
  [RIGHT_RUN_ID]: [
    manifestSpan(RIGHT_RUN_ID, 'hash-2'),
    llmSpan(RIGHT_RUN_ID, 1, {
      'gen_ai.request.temperature': 0.9,
      'gen_ai.usage.cache_read.input_tokens': 10,
      'gen_ai.usage.reasoning.output_tokens': 4,
      'om.cost.micros': 20_000,
      'om.cost.currency': 'USD',
      'om.content.request.key': RIGHT_REQ_KEY,
      'om.content.response.key': RIGHT_RES_KEY,
    }),
  ],
}

let SPANS: Record<string, unknown[]> = { ...DEFAULT_SPANS }

const TOOL_CALLS: Record<string, unknown[]> = {
  [LEFT_RUN_ID]: [{ id: 'tc-1' }, { id: 'tc-2' }],
  [RIGHT_RUN_ID]: [{ id: 'tc-3' }],
}

const GUARDRAILS: Record<string, Array<{ id: string; result: string }>> = {
  [LEFT_RUN_ID]: [
    { id: 'gr-1', result: 'pass' },
    { id: 'gr-2', result: 'warn' },
  ],
  [RIGHT_RUN_ID]: [
    { id: 'gr-3', result: 'pass' },
    { id: 'gr-4', result: 'block' },
  ],
}

const LEFT_REQ_PAYLOAD = {
  schema: 'om.llm_request.v1',
  system: 'Be brief.',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
}
const RIGHT_REQ_PAYLOAD = {
  schema: 'om.llm_request.v1',
  system: 'Be thorough.',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
}
const LEFT_RES_PAYLOAD = {
  schema: 'om.llm_response.v1',
  finishReason: 'stop',
  content: [
    { type: 'text', text: 'Refund approved.' },
    { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: { id: '1' } },
  ],
}
const RIGHT_RES_PAYLOAD = {
  schema: 'om.llm_response.v1',
  finishReason: 'stop',
  content: [
    { type: 'text', text: 'Refund denied.' },
    { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: { id: '2' } },
  ],
}

type CurrencyResolverMock = {
  getDecimalPlaces: (lookup: { code: string; tenantId: string; organizationId: string }) => Promise<number | null>
  getCurrency?: (lookup: {
    code: string
    tenantId: string
    organizationId: string
  }) => Promise<{ code: string; decimalPlaces: number; symbol: string | null } | null>
}

const DEFAULT_CURRENCY_TABLE: Record<string, { decimalPlaces: number; symbol: string | null }> = {
  USD: { decimalPlaces: 2, symbol: '$' },
  EUR: { decimalPlaces: 2, symbol: '€' },
  JPY: { decimalPlaces: 0, symbol: '¥' },
}

type SetupOptions = {
  features?: string[]
  orgId?: string
  retentionDays?: number
  currencyPrecisionService?: CurrencyResolverMock | null
}

function makeRequest(query: Record<string, string>, runId = LEFT_RUN_ID) {
  const search = new URLSearchParams(query)
  return new Request(`http://localhost/api/agent_orchestrator/runs/${runId}/compare?${search.toString()}`)
}

async function setup(options: SetupOptions = {}) {
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const { findOneWithDecryption, findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER_ID, tenantId: TENANT, orgId: options.orgId ?? ORG })
  ;(findOneWithDecryption as jest.Mock).mockImplementation(
    async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity !== AgentRun) return null
      return (
        RUNS.find(
          (run) => run.id === where.id && run.tenantId === where.tenantId && run.organizationId === where.organizationId,
        ) ?? null
      )
    },
  )
  ;(findWithDecryption as jest.Mock).mockImplementation(
    async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (where.organizationId !== ORG || where.tenantId !== TENANT) return []
      const runId = String(where.agentRunId)
      if (entity === AgentSpan) return SPANS[runId] ?? []
      if (entity === AgentToolCall) return TOOL_CALLS[runId] ?? []
      if (entity === AgentGuardrailCheck) return GUARDRAILS[runId] ?? []
      return []
    },
  )
  readPolicyMock.mockResolvedValue({
    policy: { retentionDays: options.retentionDays ?? 30 },
    source: 'tenant',
    updatedAt: null,
  })
  const loadAcl = jest.fn(async () => ({
    features: options.features ?? ['agent_orchestrator.trace.view', 'agent_orchestrator.trace.view_content'],
    isSuperAdmin: false,
    organizations: null,
  }))
  const accessLog = { log: jest.fn(async () => null) }
  const currencyService: CurrencyResolverMock | null =
    options.currencyPrecisionService === undefined
      ? {
          getDecimalPlaces: async ({ code }) => DEFAULT_CURRENCY_TABLE[code]?.decimalPlaces ?? null,
          getCurrency: async ({ code }) => {
            const entry = DEFAULT_CURRENCY_TABLE[code]
            return entry ? { code, decimalPlaces: entry.decimalPlaces, symbol: entry.symbol } : null
          },
        }
      : options.currencyPrecisionService
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'em') return { fork: () => ({}) }
      if (token === 'rbacService') return { loadAcl }
      if (token === 'accessLogService') return accessLog
      if (token === 'currencyPrecisionService') return currencyService
      return null
    },
  })
  return { accessLog }
}

describe('GET /api/agent_orchestrator/runs/:id/compare', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    readArtifactMock.mockReset()
    reportErrorMock.mockReset()
    RUNS = DEFAULT_RUNS.map((row) => ({ ...row }))
    SPANS = { ...DEFAULT_SPANS }
  })

  it('returns 404 when the other run belongs to another organization', async () => {
    await setup()

    const res = await GET(makeRequest({ with: FOREIGN_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })

    expect(res.status).toBe(404)
    expect(readArtifactMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the caller organization differs from both runs', async () => {
    await setup({ orgId: OTHER_ORG })

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })

    expect(res.status).toBe(404)
  })

  it('returns 422 for an invalid with or step', async () => {
    await setup()

    const badWith = await GET(makeRequest({ with: 'nope' }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const badStep = await GET(makeRequest({ with: RIGHT_RUN_ID, step: '-1' }), {
      params: Promise.resolve({ id: LEFT_RUN_ID }),
    })

    expect(badWith.status).toBe(422)
    expect(badStep.status).toBe(422)
  })

  it('hides the final output diff when one of the runs was started by somebody else', async () => {
    RUNS[1] = { ...RUNS[1], invokerUserId: '99999999-9999-4999-8999-999999999999' }
    await setup({ features: ['agent_orchestrator.trace.view'] })

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(responseSchema.safeParse(body).success).toBe(true)
    expect(body.contentRedacted).toBe(true)
    expect(body.diff.output).toBeNull()
    expect(body.left.outputSource).toBe('none')
    expect(body.right.outputSource).toBe('none')
    expect(body.metrics.delta.durationMs).toBe(300)
    expect(JSON.stringify(body)).not.toContain('answer')
  })

  it('returns metrics, manifest, params and final output diff without view_content while hiding llm request/response', async () => {
    const { accessLog } = await setup({ features: ['agent_orchestrator.trace.view'] })

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(responseSchema.safeParse(body).success).toBe(true)
    expect(body.content).toBe('forbidden')
    expect(body.left).not.toHaveProperty('contentStatus')
    expect(body.left.content).toEqual({ request: 'forbidden', response: 'forbidden' })
    expect(body.right.content).toEqual({ request: 'forbidden', response: 'forbidden' })
    expect(body.left.outputSource).toBe('inline')
    expect(body.right.outputSource).toBe('inline')
    expect(body.metrics.left.cost).toEqual({ amount: '0.03', currencyCode: 'USD' })
    expect(body.metrics.right.cost).toEqual({ amount: '0.02', currencyCode: 'USD' })
    expect(body.metrics.delta).toEqual({
      durationMs: 300,
      inputTokens: 50,
      outputTokens: 20,
      cachedInputTokens: 30,
      reasoningTokens: 8,
      totalTokens: 70,
      cost: { amount: '0.01', currencyCode: 'USD' },
      llmSteps: 1,
      toolCalls: 1,
      guardrails: { pass: 0, warn: 1, block: -1, total: 0 },
    })
    expect('costMinor' in body.metrics.left).toBe(false)
    expect('costMicros' in body.metrics.left).toBe(false)
    expect('costMinor' in body.metrics.delta).toBe(false)
    expect('costMicros' in body.metrics.delta).toBe(false)
    expect(body.diff.manifest).toEqual([
      { key: 'definition_hash', left: 'hash-1', right: 'hash-2' },
      { key: 'om.tools.sha256', left: 'hash-1', right: 'hash-2' },
    ])
    expect(body.diff.params).toEqual([{ key: 'gen_ai.request.temperature', left: 0.2, right: 0.9 }])
    expect(body.diff.output.entries).toEqual([
      { path: '$.answer', op: 'changed', left: 'Left answer', right: 'Right answer' },
    ])
    expect(body.diff.request).toBeUndefined()
    expect(body.diff.response).toBeUndefined()
    expect(readArtifactMock).not.toHaveBeenCalled()
    expect(accessLog.log).not.toHaveBeenCalled()
  })

  it('adds request and response diffs with trace.view_content and access-logs every content read', async () => {
    readArtifactMock.mockImplementation(async (_container, _scope, _ref, key) => {
      if (key === LEFT_REQ_KEY) return { status: 'ok', value: LEFT_REQ_PAYLOAD }
      if (key === RIGHT_REQ_KEY) return { status: 'ok', value: RIGHT_REQ_PAYLOAD }
      if (key === LEFT_RES_KEY) return { status: 'ok', value: LEFT_RES_PAYLOAD }
      if (key === RIGHT_RES_KEY) return { status: 'ok', value: RIGHT_RES_PAYLOAD }
      return { status: 'missing' }
    })
    const { accessLog } = await setup()

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID, step: '0' }), {
      params: Promise.resolve({ id: LEFT_RUN_ID }),
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(responseSchema.safeParse(body).success).toBe(true)
    expect(body.content).toBe('included')
    expect(body.left).toMatchObject({
      runId: LEFT_RUN_ID,
      content: { request: 'ok', response: 'ok' },
      llmStepCount: 2,
      spanId: `${LEFT_RUN_ID}-llm-1`,
    })
    expect(body.right).toMatchObject({
      runId: RIGHT_RUN_ID,
      content: { request: 'ok', response: 'ok' },
      llmStepCount: 1,
    })
    expect(body.diff.request.systemPrompt.lines).toEqual([
      { op: 'removed', text: 'Be brief.' },
      { op: 'added', text: 'Be thorough.' },
    ])
    expect(body.diff.request.messages.changed).toBe(false)
    expect(Object.keys(body.diff).sort()).toEqual(['manifest', 'output', 'params', 'request', 'response'])
    expect(body.diff.response.text.lines).toEqual([
      { op: 'removed', text: 'Refund approved.' },
      { op: 'added', text: 'Refund denied.' },
    ])
    expect(body.diff.response.toolCalls.entries).toEqual([
      { path: '$[0].arguments.id', op: 'changed', left: '1', right: '2' },
    ])
    expect(body.diff.response.finishReason).toBeNull()
    expect(readArtifactMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG },
      ARTIFACT_REFS.llmRequest,
      LEFT_REQ_KEY,
    )
    expect(readArtifactMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG },
      ARTIFACT_REFS.llmResponse,
      LEFT_RES_KEY,
    )
    expect(accessLog.log).toHaveBeenCalledTimes(4)
    expect(accessLog.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: TRACE_CONTENT_ACCESS_RESOURCE_KIND,
        resourceId: RIGHT_RUN_ID,
        actorUserId: USER_ID,
        context: { kind: 'llm_response', key: RIGHT_RES_KEY, apiKeyId: null },
      }),
    )
  })

  it('reads offloaded output artifact under trace.view and falls back to inline run.output when unavailable', async () => {
    RUNS[0] = { ...RUNS[0], outputArtifactKey: LEFT_OUTPUT_KEY, output: { summary: 'inline fallback' } }
    readArtifactMock.mockResolvedValueOnce({ status: 'ok', value: { answer: 'Full S3 answer', score: 0.9 } })
    await setup({ features: ['agent_orchestrator.trace.view'] })

    const resOk = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const bodyOk = await resOk.json()

    expect(resOk.status).toBe(200)
    expect(bodyOk.left.outputSource).toBe('artifact')
    expect(bodyOk.diff.output.entries).toEqual([
      { path: '$.answer', op: 'changed', left: 'Full S3 answer', right: 'Right answer' },
    ])
    expect(readArtifactMock).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG },
      ARTIFACT_REFS.runOutput,
      LEFT_OUTPUT_KEY,
    )

    readArtifactMock.mockResolvedValueOnce({ status: 'unavailable' })
    const resFallback = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const bodyFallback = await resFallback.json()

    expect(resFallback.status).toBe(200)
    expect(bodyFallback.left.outputSource).toBe('inline')
    expect(bodyFallback.diff.output.entries).toEqual(
      expect.arrayContaining([{ path: '$.summary', op: 'removed', left: 'inline fallback' }]),
    )
  })

  it('reports per-side request and response statuses instead of failing the request', async () => {
    readArtifactMock.mockImplementation(async (_container, _scope, _ref, key) => {
      if (key === LEFT_REQ_KEY) return { status: 'missing' }
      if (key === RIGHT_REQ_KEY) return { status: 'unavailable' }
      if (key === LEFT_RES_KEY) return { status: 'ok', value: LEFT_RES_PAYLOAD }
      if (key === RIGHT_RES_KEY) return { status: 'missing' }
      return { status: 'missing' }
    })
    const { accessLog } = await setup()

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.left.content).toEqual({ request: 'expired', response: 'ok' })
    expect(body.right.content).toEqual({ request: 'unavailable', response: 'expired' })
    expect(body.diff.request).toBeUndefined()
    expect(body.diff.response).toBeUndefined()
    expect(body.diff.params).toHaveLength(1)
    expect(accessLog.log).toHaveBeenCalledTimes(1)
  })

  it('marks a step without captured content or beyond the run as not_captured', async () => {
    await setup()

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID, step: '1' }), {
      params: Promise.resolve({ id: LEFT_RUN_ID }),
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.left).toMatchObject({
      content: { request: 'not_captured', response: 'not_captured' },
      spanId: `${LEFT_RUN_ID}-llm-2`,
    })
    expect(body.right).toMatchObject({
      content: { request: 'not_captured', response: 'not_captured' },
      spanId: null,
      metadata: null,
    })
    expect(body.diff.params).toEqual([{ key: 'gen_ai.request.temperature', left: 0.2, right: null }])
    expect(readArtifactMock).not.toHaveBeenCalled()
  })

  it('reports encryption_unavailable for a step whose content was not stored for lack of encryption', async () => {
    SPANS[LEFT_RUN_ID] = [
      manifestSpan(LEFT_RUN_ID, 'hash-1'),
      llmSpan(LEFT_RUN_ID, 1, { 'gen_ai.request.temperature': 0.2, 'om.content.status': 'encryption_unavailable' }),
    ]
    readArtifactMock.mockImplementation(async (_container, _scope, _ref, key) => ({
      status: 'ok',
      value: key === RIGHT_REQ_KEY ? RIGHT_REQ_PAYLOAD : RIGHT_RES_PAYLOAD,
    }))
    await setup()

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID, step: '0' }), {
      params: Promise.resolve({ id: LEFT_RUN_ID }),
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.left.content).toEqual({ request: 'encryption_unavailable', response: 'encryption_unavailable' })
    expect(readArtifactMock).toHaveBeenCalledTimes(2)
  })

  it('treats keys older than the retention window as expired without reading them', async () => {
    await setup({ retentionDays: 0 })

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const body = await res.json()

    expect(body.left.content).toEqual({ request: 'expired', response: 'expired' })
    expect(body.right.content).toEqual({ request: 'expired', response: 'expired' })
    expect(readArtifactMock).not.toHaveBeenCalled()
  })

  it('suppresses cost total and delta when a run mixes step currencies or has an unknown currency', async () => {
    SPANS[LEFT_RUN_ID] = [
      manifestSpan(LEFT_RUN_ID, 'hash-1'),
      llmSpan(LEFT_RUN_ID, 1, { 'om.cost.micros': 30_000, 'om.cost.currency': 'USD' }),
      llmSpan(LEFT_RUN_ID, 2, { 'om.cost.micros': 15_000, 'om.cost.currency': 'EUR' }),
    ]
    await setup({ features: ['agent_orchestrator.trace.view'] })

    const mixedRes = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const mixedBody = await mixedRes.json()

    expect(mixedRes.status).toBe(200)
    expect(responseSchema.safeParse(mixedBody).success).toBe(true)
    expect(mixedBody.metrics.left.cost).toBeNull()
    expect(mixedBody.metrics.right.cost).toEqual({ amount: '0.02', currencyCode: 'USD' })
    expect(mixedBody.metrics.delta.cost).toBeNull()

    SPANS[LEFT_RUN_ID] = [manifestSpan(LEFT_RUN_ID, 'hash-1')]
    RUNS[0] = { ...RUNS[0], costMinor: 5, currency: null }
    const unknownRes = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const unknownBody = await unknownRes.json()

    expect(unknownRes.status).toBe(200)
    expect(responseSchema.safeParse(unknownBody).success).toBe(true)
    expect(unknownBody.metrics.left.cost).toBeNull()
    expect(unknownBody.metrics.right.cost).toEqual({ amount: '0.02', currencyCode: 'USD' })
    expect(unknownBody.metrics.delta.cost).toBeNull()
  })

  it('publishes cross-currency sides independently and suppresses the cost delta', async () => {
    SPANS[RIGHT_RUN_ID] = [
      manifestSpan(RIGHT_RUN_ID, 'hash-2'),
      llmSpan(RIGHT_RUN_ID, 1, { 'om.cost.micros': 20_000, 'om.cost.currency': 'EUR' }),
    ]
    RUNS[1] = { ...RUNS[1], currency: 'EUR' }
    await setup({ features: ['agent_orchestrator.trace.view'] })

    const res = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(responseSchema.safeParse(body).success).toBe(true)
    expect(body.metrics.left.cost).toEqual({ amount: '0.03', currencyCode: 'USD' })
    expect(body.metrics.right.cost).toEqual({ amount: '0.02', currencyCode: 'EUR' })
    expect(body.metrics.delta.cost).toBeNull()
  })

  it('degrades cost to null when currencyPrecisionService is unavailable or errors', async () => {
    await setup({ features: ['agent_orchestrator.trace.view'], currencyPrecisionService: null })

    const noServiceRes = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const noServiceBody = await noServiceRes.json()

    expect(noServiceRes.status).toBe(200)
    expect(responseSchema.safeParse(noServiceBody).success).toBe(true)
    expect(noServiceBody.metrics.left.cost).toBeNull()
    expect(noServiceBody.metrics.right.cost).toBeNull()
    expect(noServiceBody.metrics.delta.cost).toBeNull()
    expect(reportErrorMock).not.toHaveBeenCalled()

    const lookupFailure = new Error('db connection lost')
    await setup({
      features: ['agent_orchestrator.trace.view'],
      currencyPrecisionService: {
        getDecimalPlaces: async () => {
          throw lookupFailure
        },
        getCurrency: async () => {
          throw lookupFailure
        },
      },
    })

    const errRes = await GET(makeRequest({ with: RIGHT_RUN_ID }), { params: Promise.resolve({ id: LEFT_RUN_ID }) })
    const errBody = await errRes.json()

    expect(errRes.status).toBe(200)
    expect(errBody.metrics.left.cost).toBeNull()
    expect(errBody.metrics.delta.cost).toBeNull()
    expect(reportErrorMock).toHaveBeenCalledWith(
      lookupFailure,
      expect.objectContaining({
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.run_compare_currency_lookup_failed',
        attributes: expect.objectContaining({ currencyCode: 'USD' }),
      }),
    )
  })
})
