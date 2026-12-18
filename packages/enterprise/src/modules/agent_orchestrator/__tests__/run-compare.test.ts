import {
  resolveCurrency,
  serializeMoney,
  type Currency,
} from '@open-mercato/shared/lib/money'
import {
  boundDiffValue,
  collectRunCostCurrencyCodes,
  diffFinalOutput,
  diffJsonPaths,
  diffManifests,
  diffRequestContent,
  diffRequestParams,
  diffResponseContent,
  diffRunMetrics,
  diffTextLines,
  readRequestContent,
  readResponseContent,
  requestParamsRecord,
  summarizeRunMetrics,
} from '../lib/trace/runCompare'
import { readLlmSpanMetadata } from '../lib/trace/genAiAttributes'
import type { RunManifestView } from '../lib/trace/runManifestView'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

async function makeCurrencies(
  table: Record<string, { decimalPlaces: number; symbol?: string | null }> = {
    USD: { decimalPlaces: 2, symbol: '$' },
    EUR: { decimalPlaces: 2, symbol: '€' },
    JPY: { decimalPlaces: 0, symbol: '¥' },
  },
): Promise<Map<string, Currency>> {
  const container = {
    resolve: <T,>(name: string): T => {
      if (name !== 'currencyPrecisionService') throw new Error(`[internal] missing ${name}`)
      return {
        getDecimalPlaces: async ({ code }: { code: string }) => table[code]?.decimalPlaces ?? null,
        getCurrency: async ({ code }: { code: string }) => {
          const entry = table[code]
          return entry ? { code, decimalPlaces: entry.decimalPlaces, symbol: entry.symbol ?? null } : null
        },
      } as T
    },
  }
  const map = new Map<string, Currency>()
  for (const code of Object.keys(table)) {
    map.set(code, await resolveCurrency(container, { code, ...SCOPE }))
  }
  return map
}

describe('diffManifests', () => {
  it('lists only changed run facts and manifest fields in key order', () => {
    const left: RunManifestView = {
      'om.agent.id': 'agent.a',
      'om.prompt.override': { id: 'override-1', version: 1 },
      'om.tools.names': ['search', 'lookup'],
    }
    const right: RunManifestView = {
      'om.agent.id': 'agent.a',
      'om.prompt.override': { id: 'override-1', version: 1 },
      'om.tools.names': ['search'],
      'om.provider': 'openai',
    }

    expect(
      diffManifests(
        { run: { definitionHash: 'hash-1', entryPoint: 'run_api', captureLevel: 'full' }, manifest: left },
        { run: { definitionHash: 'hash-2', entryPoint: 'run_api', captureLevel: 'metadata' }, manifest: right },
      ),
    ).toEqual([
      { key: 'capture_level', left: 'full', right: 'metadata' },
      { key: 'definition_hash', left: 'hash-1', right: 'hash-2' },
      { key: 'om.provider', left: null, right: 'openai' },
      { key: 'om.tools.names', left: ['search', 'lookup'], right: ['search'] },
    ])
  })

  it('treats object key order as equal and a missing manifest as empty', () => {
    expect(
      diffManifests(
        { run: {}, manifest: { 'om.capture': { redactPii: true, source: 'tenant' } } },
        { run: {}, manifest: { 'om.capture': { source: 'tenant', redactPii: true } } },
      ),
    ).toEqual([])
    expect(diffManifests({ run: {}, manifest: null }, { run: { invokerKind: 'user' }, manifest: { 'om.runtime': 'native' } })).toEqual([
      { key: 'invoker_kind', left: null, right: 'user' },
      { key: 'om.runtime', left: null, right: 'native' },
    ])
    expect(diffManifests({ run: {}, manifest: null }, { run: {}, manifest: null })).toEqual([])
  })
})

describe('diffRequestParams', () => {
  it('diffs normalized gen_ai.request.* values', () => {
    const left = readLlmSpanMetadata({
      'gen_ai.request.model': 'gpt-a',
      'gen_ai.request.temperature': '0.2',
      'gen_ai.request.max_tokens': 512,
      'gen_ai.usage.input_tokens': 10,
    })
    const right = readLlmSpanMetadata({
      'gen_ai.request.model': 'gpt-a',
      'gen_ai.request.temperature': 0.7,
      'gen_ai.request.max_tokens': 512,
      'gen_ai.request.seed': 7,
      'gen_ai.usage.input_tokens': 99,
    })

    expect(diffRequestParams(left, right)).toEqual([
      { key: 'gen_ai.request.seed', left: null, right: 7 },
      { key: 'gen_ai.request.temperature', left: 0.2, right: 0.7 },
    ])
  })

  it('returns an empty record for a missing step', () => {
    expect(requestParamsRecord(null)).toEqual({})
    expect(diffRequestParams(null, null)).toEqual([])
  })
})

describe('diffTextLines', () => {
  it('produces an LCS line diff around a changed section', () => {
    const diff = diffTextLines('intro\nbe brief\nrules\noutro', 'intro\nbe thorough\nrules\nextra\noutro')

    expect(diff.changed).toBe(true)
    expect(diff.truncated).toBe(false)
    expect(diff.lines).toEqual([
      { op: 'equal', text: 'intro' },
      { op: 'removed', text: 'be brief' },
      { op: 'added', text: 'be thorough' },
      { op: 'equal', text: 'rules' },
      { op: 'added', text: 'extra' },
      { op: 'equal', text: 'outro' },
    ])
  })

  it('reports identical texts as unchanged and a missing side as all added', () => {
    expect(diffTextLines('same\ntext', 'same\ntext').changed).toBe(false)
    expect(diffTextLines(null, 'one\ntwo').lines).toEqual([
      { op: 'added', text: 'one' },
      { op: 'added', text: 'two' },
    ])
  })

  it('caps lines and characters and marks the diff truncated', () => {
    const long = Array.from({ length: 50 }, (_unused, index) => `line ${index}`).join('\n')
    const byLines = diffTextLines(long, long, { maxLines: 10, maxChars: 100_000 })
    expect(byLines.truncated).toBe(true)
    expect(byLines.lines).toHaveLength(10)

    const byChars = diffTextLines('x'.repeat(500), 'y', { maxLines: 1000, maxChars: 20 })
    expect(byChars.truncated).toBe(true)
    expect(byChars.lines[0]).toEqual({ op: 'removed', text: 'x'.repeat(20) })
  })
})

describe('diffJsonPaths', () => {
  it('reports added, removed and changed paths', () => {
    const diff = diffJsonPaths(
      [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }],
      [{ role: 'user', content: 'hello there', 'x-meta': 1 }],
    )

    expect(diff.changed).toBe(true)
    expect(diff.truncated).toBe(false)
    expect(diff.entries).toEqual([
      { path: '$[0].content', op: 'changed', left: 'hello', right: 'hello there' },
      { path: '$[0]["x-meta"]', op: 'added', right: 1 },
      { path: '$[1]', op: 'removed', left: { role: 'assistant', content: 'hi' } },
    ])
  })

  it('returns no entries for structurally equal values', () => {
    expect(diffJsonPaths({ first: 1, second: [1, 2] }, { second: [1, 2], first: 1 })).toEqual({
      changed: false,
      truncated: false,
      entries: [],
    })
  })

  it('stops descending at maxDepth and keeps diffing siblings', () => {
    const diff = diffJsonPaths(
      { deep: { level: { inner: 1 } }, flat: 1 },
      { deep: { level: { inner: 2 } }, flat: 2 },
      { maxDepth: 2, maxEntries: 50, maxValueChars: 1000 },
    )

    expect(diff.truncated).toBe(true)
    expect(diff.entries.map((entry) => entry.path)).toEqual(['$.deep.level', '$.flat'])
  })

  it('caps the number of entries', () => {
    const left = Array.from({ length: 30 }, (_unused, index) => index)
    const right = left.map((value) => value + 1)
    const diff = diffJsonPaths(left, right, { maxDepth: 8, maxEntries: 5, maxValueChars: 1000 })

    expect(diff.truncated).toBe(true)
    expect(diff.entries).toHaveLength(5)
  })

  it('replaces oversized values with a truncation marker', () => {
    const diff = diffJsonPaths({ text: 'a' }, { text: 'b'.repeat(100) }, { maxDepth: 8, maxEntries: 50, maxValueChars: 20 })

    expect(diff.entries[0]).toEqual({
      path: '$.text',
      op: 'changed',
      left: 'a',
      right: { _truncated: true, originalChars: 102 },
    })
    expect(boundDiffValue('short', 20)).toBe('short')
  })
})

describe('diffRequestContent', () => {
  it('diffs the system prompt, messages and tools of two request artifacts', () => {
    const left = {
      schema: 'om.llm_request.v1',
      system: 'You are helpful.\nAnswer briefly.',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'search', description: null, inputSchema: {} }],
    }
    const right = {
      schema: 'om.llm_request.v1',
      system: 'You are helpful.\nAnswer in detail.',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    }

    const diff = diffRequestContent(left, right)

    expect(diff.systemPrompt.changed).toBe(true)
    expect(diff.messages.changed).toBe(false)
    expect(diff.tools.entries).toEqual([
      { path: '$[0]', op: 'removed', left: { name: 'search', description: null, inputSchema: {} } },
    ])
  })

  it('reads malformed payloads as empty content', () => {
    expect(readRequestContent('not an object')).toEqual({ system: null, messages: [], tools: [] })
    expect(readRequestContent({ system: 42, messages: 'x', tools: null })).toEqual({
      system: null,
      messages: [],
      tools: [],
    })
  })
})

describe('diffResponseContent', () => {
  it('diffs text lines, tool calls, structured object and finishReason', () => {
    const left = {
      schema: 'om.llm_response.v1',
      finishReason: 'tool-calls',
      content: [
        { type: 'text', text: 'Checking order.\nStatus: open' },
        { type: 'reasoning', text: 'internal thought ignored in text diff' },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'orders.get', input: { id: 'o-1' } },
      ],
      object: { verdict: 'approve', confidence: 0.9 },
    }
    const right = {
      schema: 'om.llm_response.v1',
      finishReason: 'stop',
      content: [
        { type: 'text', text: 'Checking order.\nStatus: closed' },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'orders.get', args: { id: 'o-2' } },
      ],
      object: { verdict: 'reject', confidence: 0.9 },
    }

    const diff = diffResponseContent(left, right)

    expect(diff.text.changed).toBe(true)
    expect(diff.text.lines).toEqual([
      { op: 'equal', text: 'Checking order.' },
      { op: 'removed', text: 'Status: open' },
      { op: 'added', text: 'Status: closed' },
    ])
    expect(diff.toolCalls.changed).toBe(true)
    expect(diff.toolCalls.entries).toEqual([
      { path: '$[0].arguments.id', op: 'changed', left: 'o-1', right: 'o-2' },
    ])
    expect(diff.object?.changed).toBe(true)
    expect(diff.object?.entries).toEqual([
      { path: '$.verdict', op: 'changed', left: 'approve', right: 'reject' },
    ])
    expect(diff.finishReason).toEqual({ key: 'finishReason', left: 'tool-calls', right: 'stop' })
  })

  it('omits object diff when neither side captured a structured object and reads malformed payloads safely', () => {
    expect(readResponseContent('bad')).toEqual({
      finishReason: null,
      text: null,
      toolCalls: [],
      hasObject: false,
      object: undefined,
    })
    const diff = diffResponseContent(
      { finishReason: 'stop', content: [{ type: 'text', text: 'Same' }] },
      { finishReason: 'stop', content: [{ type: 'text', text: 'Same' }] },
    )
    expect(diff.text.changed).toBe(false)
    expect(diff.toolCalls.changed).toBe(false)
    expect(diff.object).toBeUndefined()
    expect(diff.finishReason).toBeNull()
  })
})

describe('diffFinalOutput', () => {
  it('computes a bounded JSON-path diff of two run outputs', () => {
    const diff = diffFinalOutput(
      { kind: 'research', data: { summary: 'New', score: 0.85 } },
      { kind: 'research', data: { summary: 'Old', score: 0.85 } },
    )
    expect(diff.changed).toBe(true)
    expect(diff.truncated).toBe(false)
    expect(diff.entries).toEqual([{ path: '$.data.summary', op: 'changed', left: 'New', right: 'Old' }])
  })
})

describe('summarizeRunMetrics and diffRunMetrics', () => {
  it('aggregates duration, token breakdown, Money cost, steps, tool calls and guardrails and computes left-minus-right deltas', async () => {
    const currencies = await makeCurrencies()
    const left = summarizeRunMetrics({
      run: { latencyMs: 1200, inputTokens: 300, outputTokens: 100, costMinor: 4, currency: 'USD' },
      spans: [
        {
          kind: 'llm',
          durationMs: 700,
          attributes: {
            'gen_ai.usage.input_tokens': 200,
            'gen_ai.usage.output_tokens': 60,
            'gen_ai.usage.cache_read.input_tokens': 50,
            'gen_ai.usage.reasoning.output_tokens': 20,
            'om.cost.micros': 25_000,
            'om.cost.currency': 'USD',
          },
        },
        {
          kind: 'llm',
          durationMs: 400,
          attributes: {
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 40,
            'gen_ai.usage.cache_read.input_tokens': 25,
            'om.cost.micros': 15_000,
            'om.cost.currency': 'USD',
          },
        },
        { kind: 'tool', durationMs: 100 },
      ],
      currencies,
      toolCallCount: 2,
      guardrailChecks: [{ result: 'pass' }, { result: 'warn' }, { result: 'pass' }],
    })

    const right = summarizeRunMetrics({
      run: { latencyMs: null, inputTokens: null, outputTokens: null, costMinor: 2, currency: 'USD' },
      spans: [
        {
          kind: 'llm',
          durationMs: 800,
          attributes: {
            'gen_ai.usage.input_tokens': 150,
            'gen_ai.usage.output_tokens': 50,
            'gen_ai.usage.cache_read.input_tokens': 10,
            'om.cost.micros': 20_000,
            'om.cost.currency': 'USD',
          },
        },
        { kind: 'tool', durationMs: 50 },
      ],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [{ result: 'pass' }, { result: 'block' }],
    })

    expect({ ...left, cost: left.cost ? serializeMoney(left.cost) : null }).toEqual({
      durationMs: 1200,
      inputTokens: 300,
      outputTokens: 100,
      cachedInputTokens: 75,
      reasoningTokens: 20,
      totalTokens: 400,
      cost: { amount: '0.04', currencyCode: 'USD' },
      llmSteps: 2,
      toolCalls: 2,
      guardrails: { pass: 2, warn: 1, block: 0, total: 3 },
    })

    expect({ ...right, cost: right.cost ? serializeMoney(right.cost) : null }).toEqual({
      durationMs: 800,
      inputTokens: 150,
      outputTokens: 50,
      cachedInputTokens: 10,
      reasoningTokens: null,
      totalTokens: 200,
      cost: { amount: '0.02', currencyCode: 'USD' },
      llmSteps: 1,
      toolCalls: 1,
      guardrails: { pass: 1, warn: 0, block: 1, total: 2 },
    })

    const delta = diffRunMetrics(left, right)
    expect({ ...delta, cost: delta.cost ? serializeMoney(delta.cost) : null }).toEqual({
      durationMs: 400,
      inputTokens: 150,
      outputTokens: 50,
      cachedInputTokens: 65,
      reasoningTokens: null,
      totalTokens: 200,
      cost: { amount: '0.02', currencyCode: 'USD' },
      llmSteps: 1,
      toolCalls: 1,
      guardrails: { pass: 1, warn: 1, block: -1, total: 1 },
    })

    const reverseDelta = diffRunMetrics(right, left)
    expect(reverseDelta.cost ? serializeMoney(reverseDelta.cost) : null).toEqual({
      amount: '-0.02',
      currencyCode: 'USD',
    })
  })

  it('converts run.costMinor using the resolved currency precision when no step micro-costs exist', async () => {
    const currencies = await makeCurrencies()
    const usdRun = summarizeRunMetrics({
      run: { costMinor: 3, currency: 'usd' },
      spans: [{ kind: 'llm', attributes: { 'gen_ai.request.temperature': 0.2 } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const jpyRun = summarizeRunMetrics({
      run: { costMinor: 500, currency: 'JPY' },
      spans: [],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })

    expect(usdRun.cost ? serializeMoney(usdRun.cost) : null).toEqual({ amount: '0.03', currencyCode: 'USD' })
    expect(jpyRun.cost ? serializeMoney(jpyRun.cost) : null).toEqual({ amount: '500', currencyCode: 'JPY' })
    expect(diffRunMetrics(usdRun, jpyRun).cost).toBeNull()
  })

  it('suppresses cost total and delta when steps within a run have mixed currencies', async () => {
    const currencies = await makeCurrencies()
    const mixed = summarizeRunMetrics({
      run: { costMinor: 5, currency: 'USD' },
      spans: [
        { kind: 'llm', attributes: { 'om.cost.micros': 25_000, 'om.cost.currency': 'USD' } },
        { kind: 'llm', attributes: { 'om.cost.micros': 15_000, 'om.cost.currency': 'EUR' } },
      ],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const usdOnly = summarizeRunMetrics({
      run: { costMinor: 2, currency: 'USD' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 20_000, 'om.cost.currency': 'USD' } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })

    expect(mixed.cost).toBeNull()
    expect(diffRunMetrics(mixed, usdOnly).cost).toBeNull()
    expect(diffRunMetrics(usdOnly, mixed).cost).toBeNull()
  })

  it('suppresses cost total and delta when any contributing amount has an unknown or unresolved currency', async () => {
    const currencies = await makeCurrencies()
    const missingStepCurrency = summarizeRunMetrics({
      run: { costMinor: 4, currency: 'USD' },
      spans: [
        { kind: 'llm', attributes: { 'om.cost.micros': 25_000, 'om.cost.currency': 'USD' } },
        { kind: 'llm', attributes: { 'om.cost.micros': 15_000 } },
      ],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const unknownRunCurrency = summarizeRunMetrics({
      run: { costMinor: 4, currency: null },
      spans: [],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const unresolvedCurrency = summarizeRunMetrics({
      run: { costMinor: 4, currency: 'GBP' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 40_000, 'om.cost.currency': 'GBP' } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const knownUsd = summarizeRunMetrics({
      run: { costMinor: 2, currency: 'USD' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 20_000, 'om.cost.currency': 'USD' } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })

    expect(missingStepCurrency.cost).toBeNull()
    expect(unknownRunCurrency.cost).toBeNull()
    expect(unresolvedCurrency.cost).toBeNull()
    expect(diffRunMetrics(missingStepCurrency, knownUsd).cost).toBeNull()
    expect(diffRunMetrics(knownUsd, missingStepCurrency).cost).toBeNull()
    expect(diffRunMetrics(unknownRunCurrency, knownUsd).cost).toBeNull()
    expect(diffRunMetrics(knownUsd, unknownRunCurrency).cost).toBeNull()
    expect(diffRunMetrics(unresolvedCurrency, knownUsd).cost).toBeNull()
  })

  it('suppresses cost delta when left and right currencies differ in code or precision', async () => {
    const currencies = await makeCurrencies()
    const usdFourDecimals = await makeCurrencies({ USD: { decimalPlaces: 4, symbol: '$' } })
    const leftUsd = summarizeRunMetrics({
      run: { costMinor: 5, currency: 'USD' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 50_000, 'om.cost.currency': 'USD' } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const rightEur = summarizeRunMetrics({
      run: { costMinor: 4, currency: 'EUR' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 40_000, 'om.cost.currency': 'EUR' } }],
      currencies,
      toolCallCount: 0,
      guardrailChecks: [],
    })
    const rightUsdFour = summarizeRunMetrics({
      run: { costMinor: 4, currency: 'USD' },
      spans: [{ kind: 'llm', attributes: { 'om.cost.micros': 40_000, 'om.cost.currency': 'USD' } }],
      currencies: usdFourDecimals,
      toolCallCount: 0,
      guardrailChecks: [],
    })

    expect(leftUsd.cost ? serializeMoney(leftUsd.cost) : null).toEqual({ amount: '0.05', currencyCode: 'USD' })
    expect(rightEur.cost ? serializeMoney(rightEur.cost) : null).toEqual({ amount: '0.04', currencyCode: 'EUR' })
    expect(diffRunMetrics(leftUsd, rightEur).cost).toBeNull()
    expect(diffRunMetrics(leftUsd, rightUsdFour).cost).toBeNull()
  })

  it('collects distinct normalized currency codes from run and LLM spans', () => {
    expect(
      collectRunCostCurrencyCodes(
        { currency: ' usd ' },
        [
          readLlmSpanMetadata({ 'om.cost.currency': 'USD' }),
          readLlmSpanMetadata({ 'om.cost.currency': 'eur' }),
          readLlmSpanMetadata({ 'om.cost.currency': 'invalid' }),
        ],
      ),
    ).toEqual(['USD', 'EUR'])
  })
})
