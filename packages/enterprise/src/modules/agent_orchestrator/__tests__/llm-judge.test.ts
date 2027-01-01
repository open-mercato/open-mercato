import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { generateObject } from 'ai'
import { restoreMoney, snapshotMoney } from '@open-mercato/shared/lib/money'
import type { AiModelFactoryInput, AiModelResolution } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { withModelFactoryOverride } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory-context'
import { createModelJudge, runLlmJudgeForRun, serializeJudgeVerdict, type JudgeFn, type JudgeTelemetry } from '../lib/eval/llmJudge'
import { judgeRubricSchema } from '../lib/eval/judgeRubric'
import { recomputeRunCosts } from '../lib/pricing/recompute'
import { AgentRun, AgentSpan, AgentEvalAssertion, AgentEvalResult } from '../data/entities'

jest.mock('ai', () => ({
  generateObject: jest.fn(),
}))

const mockGenerateObject = generateObject as jest.MockedFunction<typeof generateObject>

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object') {
    if ('$in' in (expected as object)) {
      return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
    }
    if ('$nin' in (expected as object)) {
      return !((expected as { $nin: unknown[] }).$nin ?? []).includes(actual)
    }
    if ('amount' in (expected as object)) {
      const actualObj = actual as { amount?: unknown } | null | undefined
      return (actualObj?.amount ?? null) === (expected as { amount: unknown }).amount
    }
  }
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

function createFakeEm(seed: {
  runs?: Array<Record<string, unknown>>
  spans?: Array<Record<string, unknown>>
  assertions?: Array<Record<string, unknown>>
  results?: Array<Record<string, unknown>>
}) {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  stores.set(AgentRun, (seed.runs ?? []).map((r) => ({ ...r })))
  stores.set(AgentSpan, (seed.spans ?? []).map((s) => ({ ...s })))
  stores.set(AgentEvalAssertion, (seed.assertions ?? []).map((a) => ({ ...a })))
  stores.set(AgentEvalResult, (seed.results ?? []).map((r) => ({ ...r })))
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0
  const storeFor = (entity: unknown) => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  const em = {
    create: (entity: unknown, data: Record<string, unknown>) => ({ ...data, __entity: entity }),
    persist(row: Record<string, unknown>) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const store = storeFor((row as { __entity?: unknown }).__entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

const passingJudge: JudgeFn = async () => ({ passed: true, score: 0.9, feedback: 'looks good' })

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    ...SCOPE,
    agentId: 'a',
    input: { ticket: 'customer asks about invoice #42' },
    output: { ok: true },
    evalPassed: true,
    ...overrides,
  }
}
function judgeAssertion(key: string, config: Record<string, unknown> = { rubric: 'be helpful' }) {
  return {
    id: `assert-${key}`,
    ...SCOPE,
    key,
    appliesTo: '*',
    type: 'llm_judge',
    enabled: true,
    deletedAt: null,
    severity: 'warn',
    config,
  }
}

describe('runLlmJudgeForRun', () => {
  it('writes a warn result per llm_judge assertion and never touches evalPassed', async () => {
    const { em, storeFor } = createFakeEm({ runs: [run()], assertions: [judgeAssertion('faithfulness')] })
    const result = await runLlmJudgeForRun(em, SCOPE, 'run-1', passingJudge)

    expect(result).toEqual({ judged: 1, skipped: 0 })
    const results = storeFor(AgentEvalResult)
    expect(results).toHaveLength(1)
    expect(results[0].severity).toBe('warn')
    expect(results[0].assertionKey).toBe('faithfulness')
    expect(results[0].evidence).toEqual({ feedback: 'looks good' })
    // The judge never changes the run's gate verdict.
    expect(storeFor(AgentRun)[0].evalPassed).toBe(true)
  })

  it('is idempotent — an already-judged assertion is skipped', async () => {
    const { em, storeFor } = createFakeEm({
      runs: [run()],
      assertions: [judgeAssertion('faithfulness')],
      results: [{ id: 'pre', ...SCOPE, agentRunId: 'run-1', assertionId: 'assert-faithfulness', severity: 'warn', passed: true }],
    })
    const result = await runLlmJudgeForRun(em, SCOPE, 'run-1', passingJudge)
    expect(result).toEqual({ judged: 0, skipped: 1 })
    expect(storeFor(AgentEvalResult)).toHaveLength(1) // no new result appended
  })

  it('no-ops when the agent has no llm_judge assertions', async () => {
    const { em } = createFakeEm({ runs: [run()], assertions: [] })
    expect(await runLlmJudgeForRun(em, SCOPE, 'run-1', passingJudge)).toEqual({ judged: 0, skipped: 0 })
  })

  it('forwards run.input only when rubric.includeInput is true', async () => {
    const { em } = createFakeEm({
      runs: [run()],
      assertions: [
        judgeAssertion('without-input', { rubric: 'check output only' }),
        judgeAssertion('with-input', { rubric: 'check grounding against input', includeInput: true }),
      ],
    })
    const calls: Array<Parameters<JudgeFn>[0]> = []
    const spyJudge: JudgeFn = async (args) => {
      calls.push(args)
      return { passed: true, score: 1, feedback: 'ok' }
    }

    const result = await runLlmJudgeForRun(em, SCOPE, 'run-1', spyJudge)
    expect(result).toEqual({ judged: 2, skipped: 0 })
    expect(calls).toHaveLength(2)

    expect('runInput' in calls[0]).toBe(false)
    expect(Object.keys(calls[0]).sort()).toEqual(['rubric', 'runOutput'])

    expect(calls[1].runInput).toEqual({ ticket: 'customer asks about invoice #42' })
    expect(calls[1].rubric.includeInput).toBe(true)
  })

  it('persists an isolated system AgentSpan, attaches usage/cost to evidence, is idempotent, and never mutates AgentRun cost or tokens', async () => {
    const telemetry: JudgeTelemetry = {
      model: 'gpt-4o-mini',
      provider: 'openai',
      samples: 3,
      inputTokens: 6000,
      outputTokens: 1500,
      reasoningTokens: 600,
      cachedInputTokens: 1500,
      cost: restoreMoney({ amount: '0.001688', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      pricingSource: 'builtin',
      durationMs: 420,
    }
    const seededRun = run({
      model: 'gpt-6.1-sol',
      status: 'ok',
      inputTokens: 2000,
      outputTokens: 400,
      costMinor: 2,
      cost: { amount: '0.008000', currency: 'USD' },
      currency: 'USD',
      createdAt: new Date('2026-12-10T12:00:00.000Z'),
    })
    const existingSpans = [
      {
        id: 'span-llm-0',
        ...SCOPE,
        agentRunId: 'run-1',
        externalSpanId: 'step-0',
        sequence: 0,
        kind: 'llm',
        name: 'llm.step',
        attributes: {
          'gen_ai.usage.input_tokens': 2000,
          'gen_ai.usage.output_tokens': 400,
        },
      },
      {
        id: 'span-tool-1',
        ...SCOPE,
        agentRunId: 'run-1',
        externalSpanId: 'step-1',
        sequence: 1,
        kind: 'tool',
        name: 'catalog.lookup',
        attributes: null,
      },
    ]
    const { em, storeFor } = createFakeEm({
      runs: [seededRun],
      spans: existingSpans,
      assertions: [
        judgeAssertion('faithfulness', {
          promptTemplate: 'be faithful',
          scoring: { kind: 'binary', passDescription: 'Faithful', failDescription: 'Unfaithful' },
          model: 'openai/gpt-4o-mini',
        }),
      ],
    })
    const telemetryJudge: JudgeFn = async () => ({
      passed: true,
      score: 0.95,
      feedback: 'well grounded',
      telemetry,
    })

    const first = await runLlmJudgeForRun(em, SCOPE, 'run-1', telemetryJudge)
    expect(first).toEqual({ judged: 1, skipped: 0 })

    // AgentRun row is untouched and no synthetic AgentRun is created.
    expect(storeFor(AgentRun)).toHaveLength(1)
    expect(storeFor(AgentRun)[0]).toMatchObject({
      costMinor: 2,
      cost: { amount: '0.008000', currency: 'USD' },
      inputTokens: 2000,
      outputTokens: 400,
      evalPassed: true,
    })

    // AgentEvalResult carries compact usage and cost summaries alongside feedback.
    const evalResults = storeFor(AgentEvalResult)
    expect(evalResults).toHaveLength(1)
    expect(evalResults[0].evidence).toEqual({
      feedback: 'well grounded',
      usage: {
        model: 'gpt-4o-mini',
        provider: 'openai',
        samples: 3,
        inputTokens: 6000,
        outputTokens: 1500,
        reasoningTokens: 600,
        cachedInputTokens: 1500,
        durationMs: 420,
      },
      cost: {
        amount: '0.001688',
        currencyCode: 'USD',
        currencyDecimalPlaces: 2,
        pricingSource: 'builtin',
      },
    })

    // Isolated system AgentSpan appended after existing spans with OTel GenAI + OM attributes.
    const spans = storeFor(AgentSpan)
    expect(spans).toHaveLength(3)
    const judgeSpan = spans[2]
    expect(judgeSpan).toMatchObject({
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      agentRunId: 'run-1',
      externalSpanId: 'llm_judge:run-1:assert-faithfulness',
      sequence: 2,
      name: 'eval.llm_judge',
      kind: 'system',
      status: 'ok',
      durationMs: 420,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'openai/gpt-4o-mini',
        'gen_ai.response.model': 'gpt-4o-mini',
        'gen_ai.usage.input_tokens': 6000,
        'gen_ai.usage.output_tokens': 1500,
        'gen_ai.usage.reasoning.output_tokens': 600,
        'gen_ai.usage.cache_read.input_tokens': 1500,
        'gen_ai.evaluation.name': 'faithfulness',
        'gen_ai.evaluation.score.value': 0.95,
        'om.step.kind': 'llm_judge',
        'om.eval.assertion_key': 'faithfulness',
        'om.eval.samples': 3,
        'om.cost.micros': 1688,
        'om.cost.currency': 'USD',
        'om.cost.pricing_source': 'builtin',
        'om.latency.ms': 420,
      },
    })
    expect((judgeSpan.endedAt as Date).getTime() - (judgeSpan.startedAt as Date).getTime()).toBe(420)

    // Re-running is idempotent: no duplicate result or span.
    const second = await runLlmJudgeForRun(em, SCOPE, 'run-1', telemetryJudge)
    expect(second).toEqual({ judged: 0, skipped: 1 })
    expect(storeFor(AgentEvalResult)).toHaveLength(1)
    expect(storeFor(AgentSpan)).toHaveLength(3)

    // Even if the eval result is absent while the judge span already exists, externalSpanId dedupes the span.
    storeFor(AgentEvalResult).length = 0
    const third = await runLlmJudgeForRun(em, SCOPE, 'run-1', telemetryJudge)
    expect(third).toEqual({ judged: 1, skipped: 0 })
    expect(storeFor(AgentSpan)).toHaveLength(3)
  })

  it('recomputeRunCosts ignores kind: system llm_judge spans so agent costs stay unpolluted', async () => {
    const { em, storeFor } = createFakeEm({
      runs: [
        run({
          model: 'gpt-6.1-sol',
          status: 'ok',
          deletedAt: null,
          inputTokens: 1000,
          outputTokens: 100,
          cost: { amount: null, currency: null },
          costMinor: null,
          currency: null,
          createdAt: new Date('2026-12-10T12:00:00.000Z'),
        }),
      ],
      spans: [
        {
          id: 'span-agent-llm',
          ...SCOPE,
          agentRunId: 'run-1',
          externalSpanId: 'step-0',
          sequence: 0,
          kind: 'llm',
          name: 'llm.step',
          attributes: {
            'gen_ai.usage.input_tokens': 1000,
            'gen_ai.usage.output_tokens': 100,
          },
        },
        {
          id: 'span-judge-system',
          ...SCOPE,
          agentRunId: 'run-1',
          externalSpanId: 'llm_judge:run-1:assert-faithfulness',
          sequence: 1,
          kind: 'system',
          name: 'eval.llm_judge',
          attributes: {
            'om.step.kind': 'llm_judge',
            'gen_ai.usage.input_tokens': 500_000,
            'gen_ai.usage.output_tokens': 100_000,
          },
        },
      ],
    })

    const summary = await recomputeRunCosts(em, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId })
    expect(summary).toMatchObject({ scanned: 1, priced: 1, unpriced: 0 })
    // gpt-6.1-sol builtin rates: input $2/1M, output $10/1M -> 1000*2 + 100*10 = 3000 micros = $0.003.
    // If the system llm_judge span had been counted, totalMicros would be > 2_000_000.
    expect((storeFor(AgentRun)[0].costBreakdown as { totalMicros?: number })?.totalMicros).toBe(3000)
  })
})

describe('createModelJudge', () => {
  const ENV_KEYS = [
    'OM_AI_PROVIDER',
    'OM_AI_MODEL',
    'OM_AI_AGENT_ORCHESTRATOR_MODEL',
    'AGENT_ORCHESTRATOR_AI_MODEL',
    'OM_AI_AGENT_ORCHESTRATOR_PROVIDER',
    'AGENT_ORCHESTRATOR_AI_PROVIDER',
    'OM_AI_AVAILABLE_PROVIDERS',
    'OM_AI_AVAILABLE_MODELS_OPENAI',
    'OM_AI_AVAILABLE_MODELS_ANTHROPIC',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
  ] as const

  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    process.env.OPENAI_API_KEY = 'test-openai-key'
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key'
    process.env.OM_AI_AGENT_ORCHESTRATOR_MODEL = 'openai/gpt-4o-mini'

    mockGenerateObject.mockReset()
    mockGenerateObject.mockResolvedValue({
      object: { reasoning: 'satisfies rubric', choice: 'PASS' },
    } as never)
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  })

  function currencyContainer(em?: unknown, decimalPlaces = 2): AwilixContainer {
    return {
      resolve: (key: string) => {
        if (key === 'em') return em ?? null
        if (key === 'currencyPrecisionService') {
          return { getCurrency: async () => ({ code: 'USD', decimalPlaces, symbol: '$' }) }
        }
        return null
      },
    } as unknown as AwilixContainer
  }

  function buildRubric(overrides: { model?: string; includeInput?: boolean; maxInputChars?: number; samples?: number } = {}) {
    return judgeRubricSchema.parse({
      promptTemplate: 'Check helpfulness.',
      scoring: {
        kind: 'binary',
        passDescription: 'Helpful',
        failDescription: 'Not helpful',
      },
      ...overrides,
    })
  }

  it('passes rubric.model as callerOverride and resolves it over module env', async () => {
    const observed: Array<{ input: AiModelFactoryInput; resolution: AiModelResolution }> = []
    const judge = createModelJudge({} as AwilixContainer)

    const verdict = await withModelFactoryOverride(
      (input, resolveLive) => {
        const resolution = resolveLive()
        observed.push({ input, resolution })
        return resolution
      },
      () => judge({ rubric: buildRubric({ model: 'gpt-5-mini' }), runOutput: { answer: 'hi' } }),
    )

    expect(verdict).toMatchObject({
      passed: true,
      score: 1,
      feedback: 'satisfies rubric',
      telemetry: {
        model: 'gpt-5-mini',
        provider: 'openai',
        samples: 1,
        inputTokens: 0,
        outputTokens: 0,
        cost: null,
        pricingSource: null,
      },
    })
    expect(verdict.telemetry?.durationMs).toBeGreaterThanOrEqual(0)
    expect(observed).toHaveLength(1)
    expect(observed[0].input).toEqual({
      moduleId: 'agent_orchestrator',
      callerOverride: 'gpt-5-mini',
    })
    expect(observed[0].resolution.modelId).toBe('gpt-5-mini')
    expect(observed[0].resolution.source).toBe('caller_override')
    expect(mockGenerateObject).toHaveBeenCalledWith(
      expect.objectContaining({ model: observed[0].resolution.model }),
    )
  })

  it('resolves slash-qualified <provider>/<model> rubric.model through callerOverride', async () => {
    const observed: Array<{ input: AiModelFactoryInput; resolution: AiModelResolution }> = []
    const judge = createModelJudge({} as AwilixContainer)

    await withModelFactoryOverride(
      (input, resolveLive) => {
        const resolution = resolveLive()
        observed.push({ input, resolution })
        return resolution
      },
      () => judge({ rubric: buildRubric({ model: 'anthropic/claude-sonnet-4-5' }), runOutput: { answer: 'hi' } }),
    )

    expect(observed).toHaveLength(1)
    expect(observed[0].input).toEqual({
      moduleId: 'agent_orchestrator',
      callerOverride: 'anthropic/claude-sonnet-4-5',
    })
    expect(observed[0].resolution.providerId).toBe('anthropic')
    expect(observed[0].resolution.modelId).toBe('claude-sonnet-4-5')
    expect(observed[0].resolution.source).toBe('caller_override')
  })

  it('omits callerOverride when rubric.model is unset and falls back to module env', async () => {
    const observed: Array<{ input: AiModelFactoryInput; resolution: AiModelResolution }> = []
    const judge = createModelJudge({} as AwilixContainer)

    await withModelFactoryOverride(
      (input, resolveLive) => {
        const resolution = resolveLive()
        observed.push({ input, resolution })
        return resolution
      },
      () => judge({ rubric: buildRubric(), runOutput: { answer: 'hi' } }),
    )

    expect(observed).toHaveLength(1)
    expect(observed[0].input).toEqual({ moduleId: 'agent_orchestrator' })
    expect(observed[0].resolution.providerId).toBe('openai')
    expect(observed[0].resolution.modelId).toBe('gpt-4o-mini')
    expect(observed[0].resolution.source).toBe('module_env')
  })

  it('includes fenced runInput in the judge prompt only when rubric.includeInput is true', async () => {
    const judge = createModelJudge({} as AwilixContainer)

    await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () =>
        judge({
          rubric: buildRubric({ includeInput: true }),
          runOutput: { answer: 'hi' },
          runInput: { question: 'Where is order #99?' },
        }),
    )

    const withInputPrompt = (mockGenerateObject.mock.calls[0]?.[0] as { prompt?: string })?.prompt ?? ''
    expect(withInputPrompt).toContain('Agent input:\n[BEGIN DATA]\n{"question":"Where is order #99?"}\n[END DATA]')

    mockGenerateObject.mockClear()

    await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () =>
        judge({
          rubric: buildRubric({ includeInput: false }),
          runOutput: { answer: 'hi' },
          runInput: { question: 'Sensitive prompt context' },
        }),
    )

    const withoutInputPrompt = (mockGenerateObject.mock.calls[0]?.[0] as { prompt?: string })?.prompt ?? ''
    expect(withoutInputPrompt).not.toContain('Agent input:')
    expect(withoutInputPrompt).not.toContain('Sensitive prompt context')
  })

  it('aggregates multi-sample usage, reasoning tokens, response modelId, and builtin pricing across samples', async () => {
    mockGenerateObject.mockResolvedValue({
      object: { reasoning: 'solid answer', choice: 'PASS' },
      usage: {
        inputTokens: 2000,
        outputTokens: 500,
        inputTokenDetails: { noCacheTokens: 1500, cacheReadTokens: 500 },
        outputTokenDetails: { textTokens: 300, reasoningTokens: 200 },
      },
      response: { modelId: 'gpt-4o-mini' },
    } as never)

    const judge = createModelJudge(currencyContainer(), SCOPE)
    const verdict = await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () => judge({ rubric: buildRubric({ model: 'openai/gpt-4o-mini', samples: 3 }), runOutput: { answer: 'hi' } }),
    )

    expect(mockGenerateObject).toHaveBeenCalledTimes(3)
    expect(verdict.passed).toBe(true)
    expect(verdict.score).toBe(1)
    expect(verdict.feedback).toBe('solid answer')
    // gpt-4o-mini builtin rates: input $0.15/1M, cache_read $0.075/1M, output/reasoning $0.60/1M
    // Per sample: 1500*0.15 + 500*0.075 + 500*0.60 = 225 + 37.5 + 300 = 562.5 micros
    // 3 samples: 1687.5 micros -> rounded half-up to 1688 micros
    expect(verdict.telemetry).toMatchObject({
      model: 'gpt-4o-mini',
      provider: 'openai',
      samples: 3,
      inputTokens: 6000,
      outputTokens: 1500,
      reasoningTokens: 600,
      cachedInputTokens: 1500,
      pricingSource: 'builtin',
    })
    expect(verdict.telemetry?.cost).not.toBeNull()
    expect(snapshotMoney(verdict.telemetry!.cost!)).toEqual({
      amount: '0.001688',
      currencyCode: 'USD',
      currencyDecimalPlaces: 2,
    })
    expect(verdict.telemetry?.cost?.currency.symbol).toBe('$')
    expect(verdict.telemetry?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('forwards tenant/organization scope to DB price schedule lookup so tenant overrides apply', async () => {
    mockGenerateObject.mockResolvedValue({
      object: { reasoning: 'ok', choice: 'PASS' },
      usage: { inputTokens: 1000, outputTokens: 500 },
      response: { modelId: 'custom-tenant-judge' },
    } as never)

    const overrideRow = {
      id: 'price-override-1',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      provider: 'openai',
      model: 'custom-tenant-judge',
      source: 'override',
      currency: 'USD',
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      rules: [
        { meter: 'input', usdPerMillion: '10.00' },
        { meter: 'output', usdPerMillion: '20.00' },
      ],
      contextWindow: null,
    }
    const emFind = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      const orClauses = (where.$or as Array<Record<string, unknown>> | undefined) ?? []
      const hasTenantClause = orClauses.some((clause) => clause.tenantId === SCOPE.tenantId)
      return hasTenantClause ? [overrideRow] : []
    })
    const fakeEm = { find: emFind, fork: () => fakeEm }
    const container = currencyContainer(fakeEm)

    const judge = createModelJudge(container, SCOPE)
    const verdict = await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () => judge({ rubric: buildRubric({ model: 'openai/custom-tenant-judge', samples: 1 }), runOutput: { answer: 'hi' } }),
    )

    // 1000 * $10/1M = 10_000 micros + 500 * $20/1M = 10_000 micros = 20_000 micros ($0.02 = 2 minor)
    expect(verdict.telemetry).toMatchObject({
      model: 'custom-tenant-judge',
      pricingSource: 'override',
    })
    expect(verdict.telemetry?.cost).not.toBeNull()
    expect(snapshotMoney(verdict.telemetry!.cost!)).toEqual({
      amount: '0.02',
      currencyCode: 'USD',
      currencyDecimalPlaces: 2,
    })
    expect(verdict.telemetry?.cost?.currency.symbol).toBe('$')
  })
  it('keeps canonical money precision in trusted snapshots and API responses', () => {
    const cost = restoreMoney({ amount: '90071992547409.931688', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    const verdict = {
      passed: true,
      score: 1,
      feedback: 'ok',
      telemetry: {
        model: 'judge', samples: 1, inputTokens: 1, outputTokens: 1, durationMs: 1, cost,
      },
    }
    expect(snapshotMoney(cost)).toEqual({
      amount: '90071992547409.931688', currencyCode: 'USD', currencyDecimalPlaces: 2,
    })
    expect(serializeJudgeVerdict(verdict).telemetry?.cost).toEqual({
      amount: '90071992547409.931688', currencyCode: 'USD',
    })
  })

  it('keeps usage but omits monetary telemetry when the scoped currency cannot be resolved', async () => {
    mockGenerateObject.mockResolvedValue({
      object: { reasoning: 'ok', choice: 'PASS' },
      usage: { inputTokens: 1000, outputTokens: 100 },
      response: { modelId: 'gpt-4o-mini' },
    } as never)
    const judge = createModelJudge({ resolve: () => null } as unknown as AwilixContainer, SCOPE)
    const verdict = await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () => judge({ rubric: buildRubric(), runOutput: { answer: 'hi' } }),
    )
    expect(verdict.telemetry).toMatchObject({ inputTokens: 1000, outputTokens: 100, cost: null })
  })

  it('uses the scoped currency precision instead of an ISO fallback', async () => {
    mockGenerateObject.mockResolvedValue({
      object: { reasoning: 'ok', choice: 'PASS' },
      usage: { inputTokens: 1000, outputTokens: 100 },
      response: { modelId: 'gpt-4o-mini' },
    } as never)
    const judge = createModelJudge(currencyContainer(undefined, 4), SCOPE)
    const verdict = await withModelFactoryOverride(
      (_input, resolveLive) => resolveLive(),
      () => judge({ rubric: buildRubric(), runOutput: { answer: 'hi' } }),
    )
    expect(verdict.telemetry?.cost?.currency.decimalPlaces).toBe(4)
    expect(serializeJudgeVerdict(verdict).telemetry?.cost?.currencyCode).toBe('USD')
  })

})
