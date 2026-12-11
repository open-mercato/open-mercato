import {
  computeCost,
  simulateCache,
  sumCostBreakdowns,
  toDecimalString,
  usdPerMillionToPicoPerUnit,
  breakdownToMinor,
} from '../lib/pricing/costCalculator'
import {
  normalizeAiSdkUsage,
  normalizeAnthropicUsage,
  normalizeGeminiUsage,
  normalizeOpenAiUsage,
  normalizeTotalsUsage,
} from '../lib/pricing/usageNormalizer'
import { findDiscrepancies, UNIFORM_DISCREPANCY_METER, parseLiteLlmEntry, parseModelsDevCatalog, rulesContentHash } from '../lib/pricing/sources'
import type { PriceSchedule } from '../lib/pricing/types'

const sonnetLike: PriceSchedule = {
  id: 'test:sonnet',
  provider: 'anthropic',
  model: 'claude-test',
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  source: 'builtin',
  currency: 'USD',
  rules: [
    { meter: 'input', usdPerMillion: '3' },
    { meter: 'cache_read', usdPerMillion: '0.30' },
    { meter: 'cache_write_5m', usdPerMillion: '3.75' },
    { meter: 'cache_write_1h', usdPerMillion: '6' },
    { meter: 'output', usdPerMillion: '15' },
  ],
}

const gptLike: PriceSchedule = {
  id: 'test:gpt',
  provider: 'openai',
  model: 'gpt-test',
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  source: 'litellm',
  currency: 'USD',
  rules: [
    { meter: 'input', usdPerMillion: '2' },
    { meter: 'input', usdPerMillion: '4', when: { minPromptTokens: 272_000 } },
    { meter: 'input', usdPerMillion: '1', when: { serviceTier: 'batch' } },
    { meter: 'cache_read', usdPerMillion: '0.1' },
    { meter: 'output', usdPerMillion: '10' },
    { meter: 'output', usdPerMillion: '15', when: { minPromptTokens: 272_000 } },
  ],
}

describe('decimal price arithmetic', () => {
  it('converts per-1M decimal strings to exact pico-per-unit integers', () => {
    expect(usdPerMillionToPicoPerUnit('3')).toBe(3_000_000n)
    expect(usdPerMillionToPicoPerUnit('0.0375')).toBe(37_500n)
    expect(usdPerMillionToPicoPerUnit('1.875')).toBe(1_875_000n)
    expect(() => usdPerMillionToPicoPerUnit('1e-6')).toThrow()
  })

  it('renders float prices from catalogs without exponents or float noise', () => {
    expect(toDecimalString(3.75e-8 * 1_000_000)).toBe('0.0375')
    expect(toDecimalString(2e-6 * 1_000_000)).toBe('2')
    expect(toDecimalString(0)).toBe('0')
  })
})

describe('usage normalizers', () => {
  it('OpenAI: cached tokens are inside prompt_tokens, reasoning inside completion_tokens', () => {
    const usage = normalizeOpenAiUsage({
      prompt_tokens: 10_000,
      completion_tokens: 900,
      prompt_tokens_details: { cached_tokens: 8_000 },
      completion_tokens_details: { reasoning_tokens: 400 },
    })!
    expect(usage).toMatchObject({ inputUncached: 2_000, cacheRead: 8_000, output: 500, reasoning: 400, promptTotal: 10_000 })
  })

  it('Anthropic: input excludes cache and cache writes split into 5m / 1h', () => {
    const usage = normalizeAnthropicUsage({
      input_tokens: 1_200,
      output_tokens: 300,
      cache_read_input_tokens: 40_000,
      cache_creation_input_tokens: 10_000,
      cache_creation: { ephemeral_5m_input_tokens: 4_000, ephemeral_1h_input_tokens: 6_000 },
    })!
    expect(usage).toMatchObject({ inputUncached: 1_200, cacheRead: 40_000, cacheWrite5m: 4_000, cacheWrite1h: 6_000, promptTotal: 51_200 })
  })

  it('Gemini: cached content is inside promptTokenCount, thoughts are separate', () => {
    const usage = normalizeGeminiUsage({ promptTokenCount: 5_000, cachedContentTokenCount: 3_000, candidatesTokenCount: 200, thoughtsTokenCount: 700 })!
    expect(usage).toMatchObject({ inputUncached: 2_000, cacheRead: 3_000, output: 200, reasoning: 700 })
  })

  it('AI SDK 7 usage uses its detail split and the raw Anthropic 1h split', () => {
    const usage = normalizeAiSdkUsage({
      inputTokens: 12_000,
      outputTokens: 1_000,
      inputTokenDetails: { noCacheTokens: 2_000, cacheReadTokens: 7_000, cacheWriteTokens: 3_000 },
      outputTokenDetails: { textTokens: 600, reasoningTokens: 400 },
      raw: { cache_creation: { ephemeral_1h_input_tokens: 1_000, ephemeral_5m_input_tokens: 2_000 } },
    })!
    expect(usage).toMatchObject({ inputUncached: 2_000, cacheRead: 7_000, cacheWrite5m: 2_000, cacheWrite1h: 1_000, output: 600, reasoning: 400 })
    expect(usage.estimated).toBeUndefined()
  })

  it('totals-only usage is all uncached and flagged as an estimate', () => {
    expect(normalizeTotalsUsage(2_834, 368)).toMatchObject({ inputUncached: 2_834, output: 368, estimated: true })
    expect(normalizeTotalsUsage(null, null)).toBeNull()
  })
})

describe('computeCost', () => {
  it('bills every meter separately and keeps sub-cent precision', () => {
    const usage = normalizeTotalsUsage(2_834, 368)!
    const cost = computeCost(usage, gptLike)!
    expect(cost.totalMicros).toBe(9_348)
    expect(breakdownToMinor(cost)).toBe(1)
    expect(cost.lines.map((line) => line.meter)).toEqual(['input', 'output'])
  })

  it('moves the whole request to the higher rate above the context threshold', () => {
    const usage = normalizeOpenAiUsage({ prompt_tokens: 300_000, completion_tokens: 1_000 })!
    const cost = computeCost(usage, gptLike)!
    expect(cost.lines.find((line) => line.meter === 'input')?.usdPerMillion).toBe('4')
    expect(cost.lines.find((line) => line.meter === 'output')?.usdPerMillion).toBe('15')
  })

  it('uses a service-tier rate when one exists and falls back to standard otherwise', () => {
    const usage = normalizeOpenAiUsage({ prompt_tokens: 1_000, completion_tokens: 100 }, 'batch')!
    const cost = computeCost(usage, gptLike)!
    expect(cost.lines.find((line) => line.meter === 'input')?.usdPerMillion).toBe('1')
    expect(cost.lines.find((line) => line.meter === 'output')?.usdPerMillion).toBe('10')
  })

  it('bills reasoning at the output rate and cache writes at input when the schedule has no rule', () => {
    const usage = normalizeAiSdkUsage({
      inputTokens: 1_000,
      outputTokens: 500,
      inputTokenDetails: { noCacheTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 200 },
      outputTokenDetails: { textTokens: 300, reasoningTokens: 200 },
    })!
    const cost = computeCost(usage, gptLike)!
    expect(cost.lines.find((line) => line.meter === 'reasoning')?.usdPerMillion).toBe('10')
    expect(cost.lines.find((line) => line.meter === 'cache_write_5m')?.usdPerMillion).toBe('2')
  })

  it('sums per-step breakdowns exactly', () => {
    const step = computeCost(normalizeTotalsUsage(1_000, 100)!, gptLike)!
    const total = sumCostBreakdowns([step, step, step])!
    expect(BigInt(total.totalPico)).toBe(BigInt(step.totalPico) * 3n)
    expect(total.lines.find((line) => line.meter === 'input')?.units).toBe(3_000)
  })
})

describe('cache what-if', () => {
  it('50k prompt × 20 calls in one 5-minute window: ~3.00 USD without cache, ~0.47 USD with it', () => {
    const result = simulateCache({ promptTokens: 50_000, callsPerWindow: 20, cacheHitRatio: 1, outputTokensPerCall: 0, schedule: sonnetLike })!
    expect(result.withoutCacheMicros).toBe(3_000_000)
    expect(result.withCacheMicros).toBe(472_500)
  })

  it('one call: caching costs more than not caching', () => {
    const result = simulateCache({ promptTokens: 50_000, callsPerWindow: 1, cacheHitRatio: 1, outputTokensPerCall: 0, schedule: sonnetLike })!
    expect(result.withCacheMicros).toBeGreaterThan(result.withoutCacheMicros)
  })
})

describe('catalog parsers', () => {
  it('parses LiteLLM per-token keys, context and tier suffixes into per-1M rules', () => {
    const schedule = parseLiteLlmEntry(
      'gpt-6.1-sol',
      {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 2e-6,
        output_cost_per_token: 1e-5,
        cache_read_input_token_cost: 1e-7,
        input_cost_per_token_above_272k_tokens: 4e-6,
        input_cost_per_token_priority: 4e-6,
        input_cost_per_token_ultrafast: 1.2e-5,
        max_input_tokens: 272_000,
      },
      '2026-12-10',
    )!
    expect(schedule.provider).toBe('openai')
    expect(schedule.rules).toEqual(
      expect.arrayContaining([
        { meter: 'input', usdPerMillion: '2' },
        { meter: 'input', usdPerMillion: '4', when: { minPromptTokens: 272_000 } },
        { meter: 'input', usdPerMillion: '4', when: { serviceTier: 'priority' } },
        { meter: 'cache_read', usdPerMillion: '0.1' },
        { meter: 'output', usdPerMillion: '10' },
      ]),
    )
    expect(schedule.rules.some((rule) => rule.usdPerMillion === '12')).toBe(false)
  })

  it('skips non-chat LiteLLM entries', () => {
    expect(parseLiteLlmEntry('dall-e', { litellm_provider: 'openai', mode: 'image_generation', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }, 'x')).toBeNull()
  })

  it('parses models.dev costs including context tiers', () => {
    const [schedule] = parseModelsDevCatalog(
      {
        openai: {
          models: {
            'gpt-6.1-sol': {
              cost: { input: 2, output: 10, cache_read: 0.1, tiers: [{ input: 4, output: 15, tier: { type: 'context', size: 272_000 } }] },
              limit: { context: 400_000, input: 272_000 },
            },
          },
        },
      },
      '2026-12-10',
    )
    expect(schedule.rules).toEqual(
      expect.arrayContaining([
        { meter: 'input', usdPerMillion: '2' },
        { meter: 'input', usdPerMillion: '4', when: { minPromptTokens: 272_000 } },
      ]),
    )
    expect(schedule.contextWindow).toBe(272_000)
  })

  it('flags meters that differ by more than the threshold between sources', () => {
    const primary = { ...gptLike, rules: [{ meter: 'input' as const, usdPerMillion: '1.25' }, { meter: 'output' as const, usdPerMillion: '10' }] }
    const check = { ...gptLike, source: 'models_dev' as const, rules: [{ meter: 'input' as const, usdPerMillion: '0.75' }, { meter: 'output' as const, usdPerMillion: '10.2' }] }
    const found = findDiscrepancies(primary, check, 5)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ meter: 'input', diffPct: 40 })
  })

  it('ignores a cache meter that one source prices at zero', () => {
    const primary = { ...gptLike, rules: [{ meter: 'input' as const, usdPerMillion: '1' }, { meter: 'cache_write_5m' as const, usdPerMillion: '0' }] }
    const check = { ...gptLike, source: 'models_dev' as const, rules: [{ meter: 'input' as const, usdPerMillion: '1' }, { meter: 'cache_write_5m' as const, usdPerMillion: '0.84' }] }
    expect(findDiscrepancies(primary, check, 5)).toEqual([])
  })

  it('collapses a uniform surcharge on every meter into one entry', () => {
    const meters = [['input', '3', '3.3'], ['output', '15', '16.5'], ['cache_read', '0.3', '0.33']] as const
    const primary = { ...gptLike, rules: meters.map(([meter, value]) => ({ meter, usdPerMillion: value })) }
    const check = { ...gptLike, source: 'models_dev' as const, rules: meters.map(([meter, , value]) => ({ meter, usdPerMillion: value })) }
    const found = findDiscrepancies(primary, check, 5)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ meter: UNIFORM_DISCREPANCY_METER, primaryValue: '3', checkValue: '3.3', diffPct: 9.1 })
  })

  it('keeps per-meter entries when the ratios differ', () => {
    const primary = { ...gptLike, rules: [{ meter: 'input' as const, usdPerMillion: '1' }, { meter: 'output' as const, usdPerMillion: '10' }] }
    const check = { ...gptLike, source: 'models_dev' as const, rules: [{ meter: 'input' as const, usdPerMillion: '2' }, { meter: 'output' as const, usdPerMillion: '12' }] }
    expect(findDiscrepancies(primary, check, 5).map((entry) => entry.meter)).toEqual(['input', 'output'])
  })

  it('content hash ignores rule order', () => {
    expect(rulesContentHash([...gptLike.rules].reverse())).toBe(rulesContentHash(gptLike.rules))
  })
})
