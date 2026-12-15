import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildNativeStepRecord,
  buildNativeTracePayload,
  captureNativeRunTrace,
  extractIgnoredCallSettings,
  isNativeTraceCaptureEnabled,
  type NativeStepRecord,
} from '../lib/runtime/nativeTraceCapture'
import { ingestTrace } from '../lib/trace/traceIngestionService'
import type { NativeModelCallRecord } from '../lib/runtime/nativeModelCallRecorder'
import {
  GEN_AI_ATTRIBUTES,
  OM_LLM_ATTRIBUTES,
  STOP_SEQUENCES_MAX_COUNT,
  STOP_SEQUENCE_MAX_CHARS,
  readLlmSpanMetadata,
} from '../lib/trace/genAiAttributes'
import { computeManifestSha256 } from '../lib/trace/runManifest'
import { captureLogs } from './support/captureLogs'
import { AgentEvalAssertion, AgentRun, AgentSpan, AgentToolCall } from '../data/entities'

const mockJudgeEnqueue = jest.fn(async () => undefined)

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE: 'agent-orchestrator-llm-judge',
  getAgentOrchestratorQueue: () => ({ enqueue: (...args: unknown[]) => mockJudgeEnqueue(...args) }),
}))

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  if (expected === null) return (actual ?? null) === null
  return actual === expected
}

/** Same in-memory EM fake as trace-ingestion-service.test.ts — deterministic, no DB. */
function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  }

  const em = {
    fork() {
      return em
    },
    create(entity: unknown, data: Record<string, unknown>) {
      const row: Record<string, unknown> = { ...data }
      ;(row as { __entity?: unknown }).__entity = entity
      return row
    },
    persist(row: Record<string, unknown>) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Record<string, unknown>, _opts?: unknown) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    async count(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where)).length
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

const RUN_ID = '018f6f2a-0000-4000-8000-000000000001'
const T0 = Date.parse('2026-07-12T10:00:00.000Z')

const TWO_STEPS: NativeStepRecord[] = [
  {
    modelId: 'gpt-5-mini',
    finishReason: 'tool-calls',
    usage: { inputTokens: 100, outputTokens: 20 },
    toolCalls: [
      { toolName: 'customers.get_deal', args: { id: 'd1' }, result: { ok: true }, durationMs: 40 },
    ],
    endedAtMs: T0 + 500,
  },
  {
    modelId: 'gpt-5-mini',
    finishReason: 'stop',
    usage: { inputTokens: 60, outputTokens: 30 },
    toolCalls: [],
    endedAtMs: T0 + 900,
  },
]

function baseInput() {
  return {
    runId: RUN_ID,
    agentId: 'deals.health_check',
    steps: TWO_STEPS,
    startedAtMs: T0,
    endedAtMs: T0 + 950,
  }
}

afterEach(() => {
  delete process.env.OM_AGENT_TRACE_CAPTURE
  delete process.env.OM_AGENT_MODEL_PRICING
  delete process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE
  mockJudgeEnqueue.mockReset()
})

function buildCall(overrides: Partial<NativeModelCallRecord> = {}): NativeModelCallRecord {
  return {
    callId: 'call-0',
    stepNumber: 0,
    provider: 'openai',
    requestModel: 'gpt-5-mini',
    responseModel: 'gpt-5-mini',
    responseId: 'resp_1',
    finishReason: 'tool-calls',
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: 5 },
    callSettings: { temperature: 0.2, maxOutputTokens: 512, stopSequences: ['END'] },
    hasProviderOptions: true,
    latencyMs: 480,
    startedAtMs: T0,
    endedAtMs: T0 + 480,
    fidelity: 'exact',
    requestSha256: computeManifestSha256('request'),
    requestBytes: 2048,
    responseSha256: computeManifestSha256('response'),
    responseBytes: 256,
    systemSha256: computeManifestSha256('system'),
    toolsSha256: computeManifestSha256('tools'),
    toolCount: 3,
    messageCount: 2,
    ...overrides,
  }
}

function stepsWithCall(call: NativeModelCallRecord): NativeStepRecord[] {
  return [{ ...TWO_STEPS[0], call }, TWO_STEPS[1]]
}

describe('buildNativeTracePayload llm span metadata', () => {
  it('writes gen_ai and om keys for a step with a call record and reads them back', () => {
    const call = buildCall()
    const payload = buildNativeTracePayload({ ...baseInput(), steps: stepsWithCall(call) })
    const [stepSpan, , secondStep] = payload.spans ?? []
    const attributes = stepSpan.attributes as Record<string, unknown>

    expect(attributes).toMatchObject({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 100,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 20,
      [GEN_AI_ATTRIBUTES.operationName]: 'chat',
      [GEN_AI_ATTRIBUTES.outputType]: 'json',
      [GEN_AI_ATTRIBUTES.providerName]: 'openai',
      [GEN_AI_ATTRIBUTES.requestTemperature]: 0.2,
      [GEN_AI_ATTRIBUTES.requestMaxTokens]: 512,
      [GEN_AI_ATTRIBUTES.requestStopSequences]: ['END'],
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
      [OM_LLM_ATTRIBUTES.costMicros]: 56,
      [OM_LLM_ATTRIBUTES.costCurrency]: 'USD',
      [OM_LLM_ATTRIBUTES.costPricingSource]: 'builtin',
      [OM_LLM_ATTRIBUTES.contentStatus]: 'disabled',
      [OM_LLM_ATTRIBUTES.captureFidelity]: 'exact',
    })
    expect(attributes[GEN_AI_ATTRIBUTES.requestTopP]).toBeUndefined()
    expect(attributes).not.toHaveProperty('inputTokens')
    expect(attributes).not.toHaveProperty('finishReason')
    expect(attributes[OM_LLM_ATTRIBUTES.paramsDefaults]).toBeUndefined()
    expect(JSON.stringify(attributes)).not.toContain('providerOptions')

    expect(readLlmSpanMetadata(attributes)).toEqual({
      source: 'gen_ai',
      operationName: 'chat',
      providerName: 'openai',
      requestModel: 'gpt-5-mini',
      responseModel: 'gpt-5-mini',
      responseId: 'resp_1',
      outputType: 'json',
      params: { temperature: 0.2, maxTokens: 512, stopSequences: ['END'] },
      usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: 5 },
      finishReasons: ['tool-calls'],
      latencyMs: 480,
      costMicros: 56,
      costCurrency: 'USD',
      pricingSource: 'builtin',
      promptSystemSha256: call.systemSha256,
      toolsSha256: call.toolsSha256,
      toolsCount: 3,
      messagesCount: 2,
      contentRequestSha256: call.requestSha256,
      contentRequestBytes: 2048,
      contentResponseSha256: call.responseSha256,
      contentResponseBytes: 256,
      contentStatus: 'disabled',
      fidelity: 'exact',
    })

    expect(secondStep.attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 60,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 30,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['stop'],
    })
  })

  it('marks provider defaults and an unknown price when no params were sent and the model has no price', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(
        buildCall({ callSettings: {}, requestModel: 'local-model', responseModel: null, responseId: null }),
      ),
    })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes[OM_LLM_ATTRIBUTES.paramsDefaults]).toBe(true)
    expect(attributes[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('unknown')
    expect(attributes[OM_LLM_ATTRIBUTES.costMicros]).toBeUndefined()
    expect(attributes[GEN_AI_ATTRIBUTES.responseModel]).toBeUndefined()
    expect(attributes[GEN_AI_ATTRIBUTES.responseId]).toBeUndefined()
    expect(attributes[GEN_AI_ATTRIBUTES.requestModel]).toBe('local-model')
  })

  it('keeps exactly the gen_ai usage attributes when the capture level is off', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(buildCall()),
      captureLevel: 'off',
    })
    expect((payload.spans ?? [])[0].attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 100,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 20,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
    })
  })

  it('keeps content disabled at full when the call carries no offload outcome', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(buildCall()),
      captureLevel: 'full',
    })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes[OM_LLM_ATTRIBUTES.contentStatus]).toBe('disabled')
    expect(attributes[OM_LLM_ATTRIBUTES.contentRequestKey]).toBeUndefined()
  })

  it('writes the content keys, status and redactions of an offloaded call at full', () => {
    const call = buildCall({
      contentOutcome: {
        status: 'stored',
        requestKey: 'agent-trace-content/request-1.json',
        responseKey: 'agent-trace-content/response-1.json',
        redactions: [{ rule: 'email', count: 2 }],
      },
    })
    const payload = buildNativeTracePayload({ ...baseInput(), steps: stepsWithCall(call), captureLevel: 'full' })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes).toMatchObject({
      [OM_LLM_ATTRIBUTES.contentRequestKey]: 'agent-trace-content/request-1.json',
      [OM_LLM_ATTRIBUTES.contentResponseKey]: 'agent-trace-content/response-1.json',
      [OM_LLM_ATTRIBUTES.contentStatus]: 'stored',
      [OM_LLM_ATTRIBUTES.contentRedactions]: [{ rule: 'email', count: 2 }],
      [OM_LLM_ATTRIBUTES.contentRequestSha256]: call.requestSha256,
      [OM_LLM_ATTRIBUTES.contentResponseBytes]: 256,
    })
    expect(readLlmSpanMetadata(attributes)).toMatchObject({
      contentRequestKey: 'agent-trace-content/request-1.json',
      contentResponseKey: 'agent-trace-content/response-1.json',
      contentStatus: 'stored',
    })
  })

  it('ignores an offload outcome below the full level', () => {
    const call = buildCall({
      contentOutcome: { status: 'stored', requestKey: 'req', responseKey: 'res', redactions: [] },
    })
    const payload = buildNativeTracePayload({ ...baseInput(), steps: stepsWithCall(call), captureLevel: 'metadata' })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes[OM_LLM_ATTRIBUTES.contentStatus]).toBe('disabled')
    expect(attributes[OM_LLM_ATTRIBUTES.contentRequestKey]).toBeUndefined()
    expect(attributes[OM_LLM_ATTRIBUTES.contentResponseKey]).toBeUndefined()
  })

  it('records storage_unavailable with whichever key was stored', () => {
    const call = buildCall({
      contentOutcome: { status: 'storage_unavailable', requestKey: 'req', responseKey: null, redactions: [] },
    })
    const payload = buildNativeTracePayload({ ...baseInput(), steps: stepsWithCall(call), captureLevel: 'full' })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes[OM_LLM_ATTRIBUTES.contentStatus]).toBe('storage_unavailable')
    expect(attributes[OM_LLM_ATTRIBUTES.contentRequestKey]).toBe('req')
    expect(attributes[OM_LLM_ATTRIBUTES.contentResponseKey]).toBeUndefined()
    expect(attributes[OM_LLM_ATTRIBUTES.contentRedactions]).toBeUndefined()
  })

  it('writes the fallback call onto the synthetic span of a toolless run', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [],
      fallbackUsage: { inputTokens: 42, outputTokens: 7 },
      fallbackModel: 'claude-haiku-4-5',
      fallbackCall: buildCall({
        requestModel: 'claude-haiku-4-5',
        responseModel: null,
        provider: 'anthropic',
        finishReason: 'stop',
        usage: { inputTokens: 42, outputTokens: 7 },
        fidelity: 'reconstructed',
      }),
    })
    const spans = payload.spans ?? []
    expect(spans).toHaveLength(1)
    expect(spans[0].attributes).toMatchObject({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 42,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 7,
      [GEN_AI_ATTRIBUTES.providerName]: 'anthropic',
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['stop'],
      [OM_LLM_ATTRIBUTES.costMicros]: 77,
      [OM_LLM_ATTRIBUTES.captureFidelity]: 'reconstructed',
    })
  })

  it('caps stop sequences and keeps the span attributes under the ingest cap', () => {
    const longStops = Array.from({ length: 40 }, (_, index) => `${index}`.padEnd(500, 'x'))
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(buildCall({ callSettings: { stopSequences: longStops } })),
    })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    const stops = attributes[GEN_AI_ATTRIBUTES.requestStopSequences] as string[]
    expect(stops).toHaveLength(STOP_SEQUENCES_MAX_COUNT)
    expect(stops.every((stop) => stop.length === STOP_SEQUENCE_MAX_CHARS)).toBe(true)
    expect(JSON.stringify(attributes).length).toBeLessThanOrEqual(4000)
  })

  it('drops metadata rather than exceeding the ingest cap', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(buildCall({ responseId: 'r'.repeat(5000) })),
    })
    expect((payload.spans ?? [])[0].attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 100,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 20,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
    })
  })
})

describe('provider-dropped call settings (om.params.ignored)', () => {
  it('reads only unsupported warnings that name a call setting', () => {
    expect(
      extractIgnoredCallSettings([
        { type: 'unsupported', feature: 'temperature', details: 'temperature is not supported for reasoning models' },
        { type: 'unsupported', feature: 'toolChoice' },
        { type: 'compatibility', feature: 'topP' },
        { type: 'unsupported', feature: 'temperature' },
        'garbage',
      ]),
    ).toEqual(['temperature'])
    expect(extractIgnoredCallSettings(undefined)).toEqual([])
  })

  it('records the step warnings on the step record', () => {
    const record = buildNativeStepRecord(
      { finishReason: 'stop', usage: {}, warnings: [{ type: 'unsupported', feature: 'topP' }] },
      1,
    )
    expect(record.ignoredSettings).toEqual(['topP'])
    expect(buildNativeStepRecord({ finishReason: 'stop', usage: {} }, 1)).not.toHaveProperty('ignoredSettings')
  })

  it('drops an ignored setting from gen_ai.request.* and names it in om.params.ignored', () => {
    const call = buildCall({ callSettings: { temperature: 0.3, seed: 7, maxOutputTokens: 512 } })
    const steps = stepsWithCall(call)
    steps[0] = { ...steps[0], ignoredSettings: ['temperature', 'topP'] }
    const attributes = buildNativeTracePayload({ ...baseInput(), steps }).spans?.[0].attributes as Record<string, unknown>
    expect(attributes).not.toHaveProperty(GEN_AI_ATTRIBUTES.requestTemperature)
    expect(attributes[GEN_AI_ATTRIBUTES.requestSeed]).toBe(7)
    expect(attributes[GEN_AI_ATTRIBUTES.requestMaxTokens]).toBe(512)
    expect(attributes[OM_LLM_ATTRIBUTES.paramsIgnored]).toEqual(['temperature'])
    expect(attributes).not.toHaveProperty(OM_LLM_ATTRIBUTES.paramsDefaults)
    expect(readLlmSpanMetadata(attributes)).toMatchObject({ paramsIgnored: ['temperature'], params: { seed: 7 } })
  })

  it('marks provider defaults when every requested setting was dropped', () => {
    const steps = stepsWithCall(buildCall({ callSettings: { temperature: 0.3 } }))
    steps[0] = { ...steps[0], ignoredSettings: ['temperature'] }
    const attributes = buildNativeTracePayload({ ...baseInput(), steps }).spans?.[0].attributes as Record<string, unknown>
    expect(attributes[OM_LLM_ATTRIBUTES.paramsDefaults]).toBe(true)
    expect(attributes[OM_LLM_ATTRIBUTES.paramsIgnored]).toEqual(['temperature'])
  })

  it('applies the toolless warnings to the synthetic span', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [],
      fallbackCall: buildCall({ callSettings: { temperature: 0.3, seed: 1 } }),
      fallbackIgnoredSettings: ['temperature'],
    })
    const attributes = payload.spans?.[0].attributes as Record<string, unknown>
    expect(attributes).not.toHaveProperty(GEN_AI_ATTRIBUTES.requestTemperature)
    expect(attributes[OM_LLM_ATTRIBUTES.paramsIgnored]).toEqual(['temperature'])
  })

  it('rejects an unknown setting name when reading the attribute back', () => {
    expect(readLlmSpanMetadata({ [OM_LLM_ATTRIBUTES.paramsIgnored]: ['providerOptions'] }).paramsIgnored).toBeUndefined()
  })
})

describe('buildNativeTracePayload span attribute cap with offloaded content', () => {
  const outcome = {
    status: 'over_cap_truncated' as const,
    requestKey: 'agent-trace-content/request-cap.json',
    responseKey: 'agent-trace-content/response-cap.json',
    redactions: Array.from({ length: 60 }, (_, index) => ({ rule: `rule_${index}_${'x'.repeat(20)}`, count: index + 1 })),
  }

  function attributesFor(overrides: Partial<NativeModelCallRecord>) {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(buildCall({ contentOutcome: outcome, ...overrides })),
      captureLevel: 'full',
    })
    return (payload.spans ?? [])[0].attributes as Record<string, unknown>
  }

  it('drops stop sequences first, then redactions, keeping the content keys and status', () => {
    const longStops = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(100, 's'))
    const attributes = attributesFor({ callSettings: { temperature: 0.2, stopSequences: longStops } })
    expect(JSON.stringify(attributes).length).toBeLessThanOrEqual(4000)
    expect(attributes[GEN_AI_ATTRIBUTES.requestStopSequences]).toBeUndefined()
    expect(attributes[OM_LLM_ATTRIBUTES.contentRedactions]).toBeUndefined()
    expect(attributes[GEN_AI_ATTRIBUTES.requestTemperature]).toBe(0.2)
    expect(attributes[OM_LLM_ATTRIBUTES.contentRequestKey]).toBe(outcome.requestKey)
    expect(attributes[OM_LLM_ATTRIBUTES.contentResponseKey]).toBe(outcome.responseKey)
    expect(attributes[OM_LLM_ATTRIBUTES.contentStatus]).toBe('over_cap_truncated')
  })

  it('keeps redactions when dropping stop sequences is enough', () => {
    const smallOutcome = { ...outcome, redactions: [{ rule: 'email', count: 1 }] }
    const longStops = Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(100, 's'))
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: stepsWithCall(
        buildCall({ contentOutcome: smallOutcome, callSettings: { stopSequences: longStops }, responseId: 'r'.repeat(2500) }),
      ),
      captureLevel: 'full',
    })
    const attributes = (payload.spans ?? [])[0].attributes as Record<string, unknown>
    expect(attributes[GEN_AI_ATTRIBUTES.requestStopSequences]).toBeUndefined()
    expect(attributes[OM_LLM_ATTRIBUTES.contentRedactions]).toEqual([{ rule: 'email', count: 1 }])
  })

  it('falls back to the usage keys plus the content references, never dropping keys or status', () => {
    const call = buildCall({ contentOutcome: outcome, responseId: 'r'.repeat(5000) })
    const attributes = attributesFor({ responseId: 'r'.repeat(5000) })
    expect(attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 100,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 20,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
      [OM_LLM_ATTRIBUTES.contentRequestKey]: outcome.requestKey,
      [OM_LLM_ATTRIBUTES.contentRequestSha256]: call.requestSha256,
      [OM_LLM_ATTRIBUTES.contentRequestBytes]: 2048,
      [OM_LLM_ATTRIBUTES.contentResponseKey]: outcome.responseKey,
      [OM_LLM_ATTRIBUTES.contentResponseSha256]: call.responseSha256,
      [OM_LLM_ATTRIBUTES.contentResponseBytes]: 256,
      [OM_LLM_ATTRIBUTES.contentStatus]: 'over_cap_truncated',
    })
  })
})

describe('buildNativeTracePayload', () => {
  it('maps steps to llm spans and tool calls to child tool spans with deterministic ids', () => {
    const payload = buildNativeTracePayload(baseInput())

    expect(payload.runtime).toBe('native')
    expect(payload.externalRunId).toBe(RUN_ID)
    expect(payload.agentId).toBe('deals.health_check')
    expect(payload.model).toBe('gpt-5-mini')
    expect(payload.inputTokens).toBe(160)
    expect(payload.outputTokens).toBe(50)
    expect(payload.latencyMs).toBe(950)
    // Spans-only envelope: never regress the settled run's state (spec H2).
    expect(payload.status).toBeUndefined()
    expect(payload.output).toBeUndefined()

    const spans = payload.spans ?? []
    expect(spans).toHaveLength(3)
    expect(spans.map((span) => span.externalSpanId)).toEqual([
      `${RUN_ID}:0`,
      `${RUN_ID}:0:0`,
      `${RUN_ID}:1`,
    ])
    expect(spans.map((span) => span.sequence)).toEqual([0, 1, 2])

    const [stepSpan, toolSpan, secondStep] = spans
    expect(stepSpan.kind).toBe('llm')
    expect(stepSpan.name).toBe('llm:gpt-5-mini')
    expect(stepSpan.attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 100,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 20,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['tool-calls'],
    })
    expect(stepSpan.durationMs).toBe(500)

    expect(toolSpan.kind).toBe('tool')
    expect(toolSpan.parentExternalSpanId).toBe(`${RUN_ID}:0`)
    expect(toolSpan.toolCalls).toEqual([
      {
        toolName: 'customers.get_deal',
        requestSummary: { id: 'd1' },
        responseSummary: { ok: true },
        status: 'ok',
        latencyMs: 40,
      },
    ])

    expect(secondStep.attributes).toEqual({
      [GEN_AI_ATTRIBUTES.usageInputTokens]: 60,
      [GEN_AI_ATTRIBUTES.usageOutputTokens]: 30,
      [GEN_AI_ATTRIBUTES.responseFinishReasons]: ['stop'],
    })
  })

  it('marks failed tool calls as error spans with the error message', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [
        {
          ...TWO_STEPS[0],
          toolCalls: [
            {
              toolName: 'customers.get_deal',
              args: {},
              result: undefined,
              error: { code: 'boom', message: 'tool exploded' },
              durationMs: 10,
            },
          ],
        },
      ],
    })
    const toolSpan = (payload.spans ?? [])[1]
    expect(toolSpan.status).toBe('error')
    expect(toolSpan.toolCalls?.[0]).toMatchObject({ status: 'error', errorMessage: 'tool exploded' })
  })

  it('synthesizes one llm span for a toolless run (no step callbacks)', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [],
      fallbackUsage: { inputTokens: 42, outputTokens: 7 },
      fallbackModel: 'claude-haiku-4-5',
    })
    expect(payload.inputTokens).toBe(42)
    expect(payload.outputTokens).toBe(7)
    expect(payload.model).toBe('claude-haiku-4-5')
    const spans = payload.spans ?? []
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      externalSpanId: `${RUN_ID}:0`,
      kind: 'llm',
      durationMs: 950,
      attributes: { [GEN_AI_ATTRIBUTES.usageInputTokens]: 42, [GEN_AI_ATTRIBUTES.usageOutputTokens]: 7 },
    })
  })
})

describe('buildNativeStepRecord', () => {
  const SDK7_STEP = {
    toolCalls: [
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'customers.get_deal', input: { id: 'd1' } },
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'customers.list_people', input: { query: 'acme' } },
    ],
    toolResults: [
      { type: 'tool-result', toolCallId: 'call-1', toolName: 'customers.get_deal', input: { id: 'd1' }, output: { title: 'Big deal' } },
    ],
    content: [
      {
        type: 'tool-error',
        toolCallId: 'call-2',
        toolName: 'customers.list_people',
        input: { query: 'acme' },
        error: { name: 'ToolExecutionError', message: 'search backend down' },
      },
    ],
    finishReason: 'tool-calls',
    usage: { inputTokens: 11, outputTokens: 3 },
    response: { modelId: 'gpt-5-mini' },
  }

  it('reads AI SDK 7 tool inputs, outputs and tool-error parts', () => {
    const record = buildNativeStepRecord(SDK7_STEP, T0 + 100)
    expect(record).toMatchObject({
      modelId: 'gpt-5-mini',
      finishReason: 'tool-calls',
      usage: { inputTokens: 11, outputTokens: 3 },
      endedAtMs: T0 + 100,
    })
    expect(record.toolCalls).toEqual([
      { toolName: 'customers.get_deal', args: { id: 'd1' }, result: { title: 'Big deal' }, durationMs: 0, toolCallId: 'call-1' },
      {
        toolName: 'customers.list_people',
        args: { query: 'acme' },
        result: undefined,
        error: { code: 'ToolExecutionError', message: 'search backend down' },
        durationMs: 0,
        toolCallId: 'call-2',
      },
    ])
  })

  it('records the AI SDK tool call id on each tool span as gen_ai.tool.call.id', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [buildNativeStepRecord(SDK7_STEP, T0 + 100)],
    })
    const toolSpans = (payload.spans ?? []).filter((span) => span.kind === 'tool')
    expect(toolSpans.map((span) => span.attributes)).toEqual([
      { 'gen_ai.tool.call.id': 'call-1' },
      { 'gen_ai.tool.call.id': 'call-2' },
    ])
  })

  it('writes no tool span attributes when the step reported no call id', () => {
    const payload = buildNativeTracePayload(baseInput())
    const toolSpan = (payload.spans ?? []).find((span) => span.kind === 'tool')
    expect(toolSpan).toBeDefined()
    expect(toolSpan).not.toHaveProperty('attributes')
  })

  it('persists non-empty request/response summaries and the tool error in the trace payload', () => {
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [buildNativeStepRecord(SDK7_STEP, T0 + 100)],
    })
    const toolSpans = (payload.spans ?? []).filter((span) => span.kind === 'tool')
    expect(toolSpans).toHaveLength(2)
    expect(toolSpans[0].status).toBe('ok')
    expect(toolSpans[0].toolCalls?.[0]).toMatchObject({
      toolName: 'customers.get_deal',
      requestSummary: { id: 'd1' },
      responseSummary: { title: 'Big deal' },
      status: 'ok',
    })
    expect(toolSpans[1].status).toBe('error')
    expect(toolSpans[1].toolCalls?.[0]).toMatchObject({
      toolName: 'customers.list_people',
      requestSummary: { query: 'acme' },
      status: 'error',
      errorMessage: 'search backend down',
    })
  })

  it('keeps the legacy args/result/experimental_toToolResultError shape working', () => {
    const record = buildNativeStepRecord(
      {
        toolCalls: [
          {
            toolName: 'customers.get_deal',
            args: { id: 'd2' },
            result: { ok: false },
            experimental_toToolResultError: { code: 'denied', message: 'no access' },
            startTime: 1000,
            endTime: 1040,
          },
        ],
        finishReason: 'tool-calls',
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      T0,
    )
    expect(record.modelId).toBe('unknown')
    expect(record.toolCalls).toEqual([
      {
        toolName: 'customers.get_deal',
        args: { id: 'd2' },
        result: { ok: false },
        error: { code: 'denied', message: 'no access' },
        durationMs: 40,
      },
    ])
  })
})

describe('ingest integration (idempotent upsert onto the stamped run)', () => {
  it('appends spans to the runner-created row and re-ingest appends nothing', async () => {
    const { em, storeFor } = createFakeEm()
    // The native runner creates the run with (runtime='native', externalRunId=id).
    storeFor(AgentRun).push({
      id: RUN_ID,
      tenantId: 't1',
      organizationId: 'o1',
      agentId: 'deals.health_check',
      status: 'ok',
      input: {},
      runtime: 'native',
      externalRunId: RUN_ID,
      __entity: AgentRun,
    })

    const payload = buildNativeTracePayload(baseInput())
    const scope = { tenantId: 't1', organizationId: 'o1' }

    const first = await ingestTrace(em, scope, payload)
    expect(first.created).toBe(false)
    expect(first.runId).toBe(RUN_ID)
    expect(first.spansAppended).toBe(3)
    expect(first.toolCallsAppended).toBe(1)
    // Run status untouched by the spans-only envelope.
    expect(storeFor(AgentRun)[0].status).toBe('ok')
    expect(storeFor(AgentRun)[0].inputTokens).toBe(160)

    const again = await ingestTrace(em, scope, payload)
    expect(again.created).toBe(false)
    expect(again.spansAppended).toBe(0)
    expect(again.toolCallsAppended).toBe(0)
    expect(storeFor(AgentSpan)).toHaveLength(3)
    expect(storeFor(AgentToolCall)).toHaveLength(1)
  })
  it('stores native llm span attributes unchanged through the ingest normalizer', async () => {
    const { em, storeFor } = createFakeEm()
    const payload = buildNativeTracePayload({ ...baseInput(), steps: stepsWithCall(buildCall()) })

    await ingestTrace(em, { tenantId: 't1', organizationId: 'o1' }, payload, { trustSpanContentKeys: true })

    const storedByExternal = new Map(
      storeFor(AgentSpan).map((span) => [span.externalSpanId, span.attributes]),
    )
    const llmSpans = (payload.spans ?? []).filter((span) => span.kind === 'llm')
    expect(llmSpans.length).toBeGreaterThan(0)
    for (const span of llmSpans) {
      expect(storedByExternal.get(span.externalSpanId)).toEqual(span.attributes)
    }
  })

  it('stores the native tool call id on the tool span through the ingest normalizer', async () => {
    const { em, storeFor } = createFakeEm()
    const payload = buildNativeTracePayload({
      ...baseInput(),
      steps: [
        {
          ...TWO_STEPS[0],
          toolCalls: [{ toolName: 'customers.get_deal', args: { id: 'd1' }, result: { ok: true }, durationMs: 5, toolCallId: 'call-7' }],
        },
      ],
    })

    await ingestTrace(em, { tenantId: 't1', organizationId: 'o1' }, payload)

    const toolSpan = storeFor(AgentSpan).find((span) => span.kind === 'tool')
    expect(toolSpan?.attributes).toEqual({ 'gen_ai.tool.call.id': 'call-7' })
  })
})

describe('captureNativeRunTrace', () => {
  it('never throws when the EM explodes (best-effort)', async () => {
    const logs = captureLogs()
    try {
      const container = {
        resolve: () => {
          throw new Error('[internal] no em')
        },
      }
      await expect(
        captureNativeRunTrace(container, { tenantId: 't1', organizationId: 'o1' }, baseInput()),
      ).resolves.toBeUndefined()
      expect(logs.at('warn').map((record) => record.message)).toContain(
        'native trace capture failed for run',
      )
    } finally {
      logs.restore()
    }
  })

  it('OM_AGENT_TRACE_CAPTURE=off disables capture and does not enqueue live judge', async () => {
    process.env.OM_AGENT_TRACE_CAPTURE = 'off'
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    expect(isNativeTraceCaptureEnabled()).toBe(false)
    const resolve = jest.fn()
    await captureNativeRunTrace(
      { resolve },
      { tenantId: 't1', organizationId: 'o1' },
      baseInput(),
    )
    expect(resolve).not.toHaveBeenCalled()
    expect(mockJudgeEnqueue).not.toHaveBeenCalled()
  })

  it('enqueues live llm_judge once for a sampled runtime native run with an enabled assertion', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const scope = { tenantId: 't1', organizationId: 'o1' }
    const { em, storeFor } = createFakeEm()
    storeFor(AgentRun).push({
      id: RUN_ID,
      ...scope,
      agentId: 'deals.health_check',
      source: 'runtime',
      status: 'ok',
      input: {},
      runtime: 'native',
      externalRunId: RUN_ID,
      __entity: AgentRun,
    })
    storeFor(AgentEvalAssertion).push({
      id: 'judge-1',
      ...scope,
      type: 'llm_judge',
      enabled: true,
      deletedAt: null,
      appliesTo: 'deals.health_check',
      __entity: AgentEvalAssertion,
    })

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`[internal] no ${name}`)
      },
    }

    await captureNativeRunTrace(container, scope, baseInput())

    expect(mockJudgeEnqueue).toHaveBeenCalledTimes(1)
    expect(mockJudgeEnqueue).toHaveBeenCalledWith({ runId: RUN_ID, scope })
  })

  it('does not enqueue live llm_judge when no assertion is enabled or the run is outside the sample', async () => {
    const scope = { tenantId: 't1', organizationId: 'o1' }
    const makeContainerFor = (withAssertion: boolean) => {
      const { em, storeFor } = createFakeEm()
      storeFor(AgentRun).push({
        id: RUN_ID,
        ...scope,
        agentId: 'deals.health_check',
        source: 'runtime',
        status: 'ok',
        input: {},
        runtime: 'native',
        externalRunId: RUN_ID,
        __entity: AgentRun,
      })
      if (withAssertion) {
        storeFor(AgentEvalAssertion).push({
          id: 'judge-1',
          ...scope,
          type: 'llm_judge',
          enabled: true,
          deletedAt: null,
          appliesTo: '*',
          __entity: AgentEvalAssertion,
        })
      }
      return {
        resolve: (name: string) => {
          if (name === 'em') return em
          throw new Error(`[internal] no ${name}`)
        },
      }
    }

    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    await captureNativeRunTrace(makeContainerFor(false), scope, baseInput())
    expect(mockJudgeEnqueue).not.toHaveBeenCalled()

    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '0'
    await captureNativeRunTrace(makeContainerFor(true), scope, baseInput())
    expect(mockJudgeEnqueue).not.toHaveBeenCalled()
  })

  it('does not enqueue live llm_judge for native runs with source="eval"', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    const scope = { tenantId: 't1', organizationId: 'o1' }
    const { em, storeFor } = createFakeEm()
    storeFor(AgentRun).push({
      id: RUN_ID,
      ...scope,
      agentId: 'deals.health_check',
      source: 'eval',
      status: 'ok',
      input: {},
      runtime: 'native',
      externalRunId: RUN_ID,
      __entity: AgentRun,
    })
    storeFor(AgentEvalAssertion).push({
      id: 'judge-1',
      ...scope,
      type: 'llm_judge',
      enabled: true,
      deletedAt: null,
      appliesTo: '*',
      __entity: AgentEvalAssertion,
    })

    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`[internal] no ${name}`)
      },
    }

    await captureNativeRunTrace(container, scope, baseInput())

    expect(storeFor(AgentSpan)).toHaveLength(3)
    expect(mockJudgeEnqueue).not.toHaveBeenCalled()
  })

  it('does not fail native trace capture when the llm_judge queue throws', async () => {
    process.env.OM_AGENT_LLM_JUDGE_SAMPLE_RATE = '1'
    mockJudgeEnqueue.mockRejectedValueOnce(new Error('queue offline'))
    const scope = { tenantId: 't1', organizationId: 'o1' }
    const { em, storeFor } = createFakeEm()
    storeFor(AgentRun).push({
      id: RUN_ID,
      ...scope,
      agentId: 'deals.health_check',
      source: 'runtime',
      status: 'ok',
      input: {},
      runtime: 'native',
      externalRunId: RUN_ID,
      __entity: AgentRun,
    })
    storeFor(AgentEvalAssertion).push({
      id: 'judge-1',
      ...scope,
      type: 'llm_judge',
      enabled: true,
      deletedAt: null,
      appliesTo: '*',
      __entity: AgentEvalAssertion,
    })
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`[internal] no ${name}`)
      },
    }
    const logs = captureLogs()

    try {
      await expect(captureNativeRunTrace(container, scope, baseInput())).resolves.toBeUndefined()
      expect(storeFor(AgentSpan)).toHaveLength(3)
      expect(logs.at('warn').map((record) => record.message)).toContain('failed to enqueue llm_judge job')
    } finally {
      logs.restore()
    }
  })
})
