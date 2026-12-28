/** @jest-environment node */
import { computeCostMicros, computeCostMinor, resolveModelPrice } from '../lib/runtime/modelPricing'
import { OM_LLM_ATTRIBUTES } from '../lib/trace/genAiAttributes'
import { buildIngestLlmMetadataAttributes } from '../lib/trace/ingestLlmAttributes'
import { captureLogs } from './support/captureLogs'

describe('modelPricing — Q8 minimal pricing config', () => {
  const envBackup = { pricing: process.env.OM_AGENT_MODEL_PRICING, currency: process.env.OM_AGENT_COST_CURRENCY }
  afterEach(() => {
    if (envBackup.pricing === undefined) delete process.env.OM_AGENT_MODEL_PRICING
    else process.env.OM_AGENT_MODEL_PRICING = envBackup.pricing
    if (envBackup.currency === undefined) delete process.env.OM_AGENT_COST_CURRENCY
    else process.env.OM_AGENT_COST_CURRENCY = envBackup.currency
    jest.restoreAllMocks()
  })

  it('computes the estimated cost for a known model (spec formula, cents)', () => {
    delete process.env.OM_AGENT_MODEL_PRICING
    delete process.env.OM_AGENT_COST_CURRENCY
    // claude-sonnet-4-5 defaults: 3 / 15 USD per 1M.
    // (200_000 × 3 + 100_000 × 15) / 1M × 100 = (0.6 + 1.5) × 100 = 210 cents.
    expect(computeCostMinor('claude-sonnet-4-5', 200_000, 100_000)).toEqual({
      costMinor: 210,
      currency: 'USD',
    })
  })

  it('returns null for an unknown model — never a guess', () => {
    expect(computeCostMinor('some-unknown-model', 1000, 1000)).toBeNull()
    expect(resolveModelPrice('some-unknown-model')).toBeNull()
  })

  it('returns null when no token counts exist', () => {
    expect(computeCostMinor('gpt-5-mini', null, null)).toBeNull()
    expect(computeCostMinor(null, 100, 100)).toBeNull()
  })

  it('resolves slash-qualified and date-suffixed model ids', () => {
    expect(resolveModelPrice('anthropic/claude-sonnet-4-5')).not.toBeNull()
    expect(resolveModelPrice('claude-haiku-4-5-20251001')).not.toBeNull()
    expect(resolveModelPrice('openai/gpt-4o-mini')).not.toBeNull()
  })

  it('env override wins over the code defaults and adds new models', () => {
    process.env.OM_AGENT_MODEL_PRICING = JSON.stringify({
      'gpt-5-mini': { inputPer1M: 1, outputPer1M: 2 },
      'my-custom-model': { inputPer1M: 10, outputPer1M: 20 },
    })
    // Overridden: 1M in × 1 + 1M out × 2 = 3 USD = 300 cents.
    expect(computeCostMinor('gpt-5-mini', 1_000_000, 1_000_000)).toEqual({
      costMinor: 300,
      currency: 'USD',
    })
    expect(resolveModelPrice('my-custom-model')).toMatchObject({ inputPer1M: 10, outputPer1M: 20 })
    // Non-overridden defaults survive the merge.
    expect(resolveModelPrice('gpt-4o')).not.toBeNull()
  })

  it('falls back to defaults on malformed env JSON (with an internal warning)', () => {
    const logs = captureLogs()
    process.env.OM_AGENT_MODEL_PRICING = '{not json'
    expect(resolveModelPrice('gpt-5-mini')).toMatchObject({ inputPer1M: 0.25, outputPer1M: 2 })
    expect(logs.at('warn').map((record) => record.message)).toContain(
      'OM_AGENT_MODEL_PRICING is not valid JSON; using default pricing',
    )
    logs.restore()
  })

  it('skips malformed entries but keeps valid ones', () => {
    const logs = captureLogs()
    process.env.OM_AGENT_MODEL_PRICING = JSON.stringify({
      good: { inputPer1M: 5, outputPer1M: 5 },
      bad: { inputPer1M: 'x' },
    })
    expect(resolveModelPrice('good')).not.toBeNull()
    expect(resolveModelPrice('bad')).toBeNull()
    expect(logs.at('warn').map((record) => record.fields.model)).toContain('bad')
    logs.restore()
  })

  it('OM_AGENT_COST_CURRENCY sets the estimate currency (validated, uppercased)', () => {
    process.env.OM_AGENT_COST_CURRENCY = 'pln'
    expect(computeCostMinor('gpt-4o-mini', 1000, 1000)?.currency).toBe('PLN')
    process.env.OM_AGENT_COST_CURRENCY = 'not-a-code'
    expect(computeCostMinor('gpt-4o-mini', 1000, 1000)?.currency).toBe('USD')
  })

  describe('computeCostMicros', () => {
    beforeEach(() => {
      delete process.env.OM_AGENT_MODEL_PRICING
      delete process.env.OM_AGENT_COST_CURRENCY
    })

    it('is consistent with computeCostMinor for the same usage', () => {
      const micros = computeCostMicros('claude-sonnet-4-5', { inputTokens: 200_000, outputTokens: 100_000 })
      expect(micros).toEqual({ micros: 2_100_000, currency: 'USD', pricingSource: 'default' })
      expect(computeCostMinor('claude-sonnet-4-5', 200_000, 100_000)?.costMinor).toBe(
        Math.round((micros?.micros ?? 0) / 10_000),
      )
    })

    it('reports env_override when the override supplies the price', () => {
      process.env.OM_AGENT_MODEL_PRICING = JSON.stringify({ 'gpt-5': { inputPer1M: 1, outputPer1M: 2 } })
      expect(computeCostMicros('openai/gpt-5', { inputTokens: 1000, outputTokens: 1000 })).toEqual({
        micros: 3000,
        currency: 'USD',
        pricingSource: 'env_override',
      })
      expect(computeCostMicros('gpt-4o', { inputTokens: 1, outputTokens: 0 })?.pricingSource).toBe('default')
    })

    it('returns null for an unknown or absent model', () => {
      expect(computeCostMicros('some-unknown-model', { inputTokens: 10, outputTokens: 10 })).toBeNull()
      expect(computeCostMicros(null, { inputTokens: 10, outputTokens: 10 })).toBeNull()
    })

    it('keeps non-zero micros for a small step where minor units round to zero', () => {
      const usage = { inputTokens: 120, outputTokens: 40 }
      expect(computeCostMinor('gpt-4o-mini', usage.inputTokens, usage.outputTokens)?.costMinor).toBe(0)
      expect(computeCostMicros('gpt-4o-mini', usage)?.micros).toBe(42)
    })

    it('treats missing token counts as zero and honors the currency', () => {
      process.env.OM_AGENT_COST_CURRENCY = 'eur'
      expect(computeCostMicros('gpt-4o-mini', { inputTokens: null, outputTokens: 1000 })).toEqual({
        micros: 600,
        currency: 'EUR',
        pricingSource: 'default',
      })
    })

    it('resolves claude-sonnet-5 from the builtin pricing snapshot (G8)', () => {
      // claude-sonnet-5 builtin: 2 USD/1M input, 10 USD/1M output.
      expect(resolveModelPrice('claude-sonnet-5')).toEqual({
        inputPer1M: 2,
        outputPer1M: 10,
        currency: 'USD',
      })
      expect(computeCostMicros('anthropic/claude-sonnet-5', { inputTokens: 100_000, outputTokens: 50_000 })).toEqual({
        micros: 700_000,
        currency: 'USD',
        pricingSource: 'default',
      })
    })
  })

  describe('buildIngestLlmMetadataAttributes pricing via resolveStaticPriceSchedule (G8)', () => {
    beforeEach(() => {
      delete process.env.OM_AGENT_MODEL_PRICING
      delete process.env.OM_AGENT_COST_CURRENCY
    })

    it('prices claude-sonnet-5 including cached input reads via the builtin snapshot', () => {
      // inputTotal = 100_000, cacheRead = 40_000 => inputUncached = 60_000
      // 60_000 × 2 + 40_000 × 0.2 + 10_000 × 10 = 120_000 + 8_000 + 100_000 = 228_000 micros.
      const attrs = buildIngestLlmMetadataAttributes({
        provider: 'anthropic',
        requestModel: 'claude-sonnet-5',
        responseModel: 'claude-sonnet-5',
        usage: {
          inputTokens: 100_000,
          outputTokens: 10_000,
          cachedInputTokens: 40_000,
        },
      })
      expect(attrs[OM_LLM_ATTRIBUTES.costMicros]).toBe(228_000)
      expect(attrs[OM_LLM_ATTRIBUTES.costCurrency]).toBe('USD')
      expect(attrs[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('builtin')
    })

    it('marks empty usage or unknown model as pricing_source unknown', () => {
      const emptyUsage = buildIngestLlmMetadataAttributes({
        provider: 'anthropic',
        responseModel: 'claude-sonnet-5',
        usage: {},
      })
      expect(emptyUsage[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('unknown')
      expect(emptyUsage[OM_LLM_ATTRIBUTES.costMicros]).toBeUndefined()

      const unknownModel = buildIngestLlmMetadataAttributes({
        provider: 'custom',
        responseModel: 'unknown-model-xyz',
        usage: { inputTokens: 1000, outputTokens: 500 },
      })
      expect(unknownModel[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('unknown')
      expect(unknownModel[OM_LLM_ATTRIBUTES.costMicros]).toBeUndefined()
    })

    it('honors OM_AGENT_MODEL_PRICING env override in ingested LLM spans', () => {
      process.env.OM_AGENT_MODEL_PRICING = JSON.stringify({
        'claude-sonnet-5': { inputPer1M: 5, outputPer1M: 20 },
      })
      const attrs = buildIngestLlmMetadataAttributes({
        provider: 'anthropic',
        responseModel: 'claude-sonnet-5',
        usage: { inputTokens: 1000, outputTokens: 500 },
      })
      expect(attrs[OM_LLM_ATTRIBUTES.costMicros]).toBe(15_000)
      expect(attrs[OM_LLM_ATTRIBUTES.costCurrency]).toBe('USD')
      expect(attrs[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('env')
    })

    it('preserves OM_AGENT_COST_CURRENCY label on static schedules without FX conversion', () => {
      process.env.OM_AGENT_COST_CURRENCY = 'eur'
      const builtinAttrs = buildIngestLlmMetadataAttributes({
        provider: 'anthropic',
        responseModel: 'claude-sonnet-5',
        usage: { inputTokens: 100_000, outputTokens: 10_000 },
      })
      // 100_000 × 2 + 10_000 × 10 = 300_000 micros (no FX conversion), labeled EUR.
      expect(builtinAttrs[OM_LLM_ATTRIBUTES.costMicros]).toBe(300_000)
      expect(builtinAttrs[OM_LLM_ATTRIBUTES.costCurrency]).toBe('EUR')
      expect(builtinAttrs[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('builtin')

      process.env.OM_AGENT_MODEL_PRICING = JSON.stringify({
        'claude-sonnet-5': { inputPer1M: 5, outputPer1M: 20 },
      })
      const envAttrs = buildIngestLlmMetadataAttributes({
        provider: 'anthropic',
        responseModel: 'claude-sonnet-5',
        usage: { inputTokens: 1000, outputTokens: 500 },
      })
      expect(envAttrs[OM_LLM_ATTRIBUTES.costMicros]).toBe(15_000)
      expect(envAttrs[OM_LLM_ATTRIBUTES.costCurrency]).toBe('EUR')
      expect(envAttrs[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('env')

      const explicitScheduleAttrs = buildIngestLlmMetadataAttributes(
        {
          provider: 'anthropic',
          responseModel: 'claude-sonnet-5',
          usage: { inputTokens: 1000, outputTokens: 500 },
        },
        {
          id: 'override-gbp',
          provider: 'anthropic',
          model: 'claude-sonnet-5',
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          source: 'override',
          currency: 'GBP',
          rules: [
            { meter: 'input', usdPerMillion: '4' },
            { meter: 'output', usdPerMillion: '10' },
          ],
        },
      )
      expect(explicitScheduleAttrs[OM_LLM_ATTRIBUTES.costMicros]).toBe(9_000)
      expect(explicitScheduleAttrs[OM_LLM_ATTRIBUTES.costCurrency]).toBe('GBP')
      expect(explicitScheduleAttrs[OM_LLM_ATTRIBUTES.costPricingSource]).toBe('override')
    })
  })
})
