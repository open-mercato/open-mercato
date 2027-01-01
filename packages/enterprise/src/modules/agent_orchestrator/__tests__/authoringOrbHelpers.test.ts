/** @jest-environment node */
import { restoreMoney, snapshotMoney } from '@open-mercato/shared/lib/money'

function usd(amount: string) {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: 2 })
}
import {
  DEFAULT_ORB_PALETTE,
  orbPaletteSwatchStyle,
  resolveOrbPalette,
} from '../components/authoring/orbPalettes'
import {
  computeAuthoringTokenBreakdown,
  estimateTokensClient,
  formatUsdEstimate,
  hasFactPathInForm,
  parseSampleInputObject,
  resolveEffectiveModelItem,
} from '../components/authoring/orbTokenEstimate'
import { buildManagedProposalSchema, initialCreateForm, type AuthoringCatalogDto } from '../components/authoring/types'

const sampleCatalog: AuthoringCatalogDto = {
  tools: [
    {
      id: 'customers.get_deal',
      moduleId: 'customers',
      label: 'Get Deal',
      description: 'Reads a deal record',
      requiredFeatures: ['customers.deals.view'],
      estimatedTokens: 120,
    },
    {
      id: 'sales.get_order',
      moduleId: 'sales',
      label: 'Get Order',
      description: 'Reads an order',
      requiredFeatures: ['sales.orders.view'],
      estimatedTokens: 80,
    },
  ],
  skills: [
    {
      id: 'sales.playbook',
      label: 'Sales Playbook',
      description: 'Order triage rules',
      tools: ['sales.get_order'],
      estimatedTokens: 200,
    },
  ],
  allowedActions: [],
  providers: [
    {
      id: 'openai',
      label: 'OpenAI',
      defaultModel: 'gpt-5-mini',
      models: [
        {
          id: 'gpt-5-mini',
          label: 'GPT-5 Mini',
          tags: ['fast'],
          inputModalities: ['text', 'image', 'pdf'],
          pricing: { inputPerMillionUsd: snapshotMoney(usd('0.25')), outputPerMillionUsd: snapshotMoney(usd('2')) },
        },
        {
          id: 'o3-pro',
          label: 'o3 Pro',
          tags: ['reasoning'],
          inputModalities: ['text'],
          pricing: { inputPerMillionUsd: snapshotMoney(usd('20')), outputPerMillionUsd: snapshotMoney(usd('80')) },
        },
      ],
    },
  ],
  resolvedDefault: {
    providerId: 'openai',
    modelId: 'gpt-5-mini',
    source: 'tenant_override',
  },
}

describe('orbPalettes', () => {
  it('resolves tier/tag palettes deterministically for flagship, fast, and reasoning models', () => {
    const fast = resolveOrbPalette({ providerId: 'openai', modelId: 'gpt-5-mini', tags: ['budget'] })
    const reasoning = resolveOrbPalette({ providerId: 'openai', modelId: 'o3', tags: ['reasoning'] })
    const opus = resolveOrbPalette({ providerId: 'anthropic', modelId: 'claude-opus-4-6' })

    expect(fast.id).toBe('tier-fast')
    expect(reasoning.id).toBe('tier-reasoning')
    expect(opus.id).toBe('tier-flagship')
    expect(orbPaletteSwatchStyle(fast)).toContain('radial-gradient')
  })

  it('deterministically hashes unknown/local models into the curated palette pool', () => {
    const a = resolveOrbPalette({ providerId: 'ollama', modelId: 'my-custom-org-model-70b' })
    const b = resolveOrbPalette({ providerId: 'ollama', modelId: 'my-custom-org-model-70b' })
    expect(a).toEqual(b)
    expect(a.id).toMatch(/^pool-/)
  })

  it('returns the default palette when provider and model are unset', () => {
    const fallback = resolveOrbPalette({ providerId: null, modelId: null })
    expect(fallback.id).toBe(DEFAULT_ORB_PALETTE.id)
  })
})

describe('orbTokenEstimate', () => {
  it('estimates tokens, calculates billed cost per run, and formats USD', () => {
    expect(estimateTokensClient('')).toBe(0)
    expect(estimateTokensClient('hello world')).toBeGreaterThan(0)
    expect(formatUsdEstimate(null)).toBe('—')
    expect(formatUsdEstimate(usd('0.00001'))).toBe('<$0.0001')
    expect(formatUsdEstimate(usd('0.0123'))).toBe('$0.0123')
    expect(formatUsdEstimate(usd('1234.5'), 'en')).toBe('$1,234.50')
    expect(formatUsdEstimate(usd('90071992547409.93'), 'en')).toBe('$90,071,992,547,409.93')

    const form = {
      ...initialCreateForm(),
      instructions: 'Inspect customer deals and summarize renewal risks clearly.',
      tools: ['customers.get_deal'],
      skills: ['sales.playbook'],
      maxSteps: '4',
      sampleInputText: '{"dealId":"d-1","amount":2500}',
    }
    const breakdown = computeAuthoringTokenBreakdown(form, sampleCatalog, new Set(['sales.get_order']))

    expect(breakdown.expectedSteps).toBe(3)
    expect(breakdown.toolsTokens).toBe(200)
    expect(breakdown.skillsTokens).toBe(200)
    expect(breakdown.instructionsBilledTokens).toBe(breakdown.instructionsTokens * 3)
    expect(breakdown.totalPromptTokens).toBe(
      breakdown.instructionsTokens + breakdown.toolsTokens + breakdown.skillsTokens + breakdown.outcomeTokens + breakdown.sampleTokens,
    )
    expect(breakdown.instructionsCostPerRunUsd).not.toBeNull()
    expect(breakdown.instructionsCostPerRunUsd!.amount.gt(0)).toBe(true)
    expect(breakdown.instructionsCostPerRunUsd!.currency.code).toBe('USD')
    expect(breakdown.instructionsCostPerRunUsd!.amount.toFixed()).toBe(
      usd('0.25').amount.times(`${breakdown.instructionsBilledTokens}e-6`).toFixed(),
    )

    const resolved = resolveEffectiveModelItem(form, sampleCatalog)
    expect(resolved.providerId).toBe('openai')
    expect(resolved.modelId).toBe('gpt-5-mini')
    expect(resolved.item?.id).toBe('gpt-5-mini')
  })

  it('keeps sub-cent token prices exact during estimate arithmetic', () => {
    const pricing = {
      inputPerMillionUsd: snapshotMoney(usd('0.12345678901234567890123456789')),
      outputPerMillionUsd: snapshotMoney(usd('0.5')),
    }
    const catalog: AuthoringCatalogDto = {
      ...sampleCatalog,
      providers: [{ ...sampleCatalog.providers[0], models: [{ id: 'precise-model', label: 'Precise', pricing }] }],
    }
    const form = {
      ...initialCreateForm(),
      instructions: 'One exact estimate.',
      defaultProvider: 'openai',
      defaultModel: 'precise-model',
    }
    const breakdown = computeAuthoringTokenBreakdown(form, catalog, new Set())
    expect(breakdown.instructionsCostPerRunUsd?.amount.toFixed()).toBe(
      usd(pricing.inputPerMillionUsd.amount).amount.times(`${breakdown.instructionsBilledTokens}e-6`).toFixed(),
    )
  })

  it('parses sample input JSON objects and validates Caseload fact paths', () => {
    expect(parseSampleInputObject('   ')).toEqual({ state: 'empty', value: null })
    expect(parseSampleInputObject('{"deal":{"amount":100}}')).toEqual({
      state: 'valid',
      value: { deal: { amount: 100 } },
    })
    expect(parseSampleInputObject('[1,2,3]')).toEqual({ state: 'invalid', value: null })
    expect(parseSampleInputObject('{bad')).toEqual({ state: 'invalid', value: null })

    const form = {
      ...initialCreateForm(),
      sampleInputText: '{"deal":{"amount":100}}',
    }
    expect(hasFactPathInForm(form, { label: 'Amount', source: 'input', path: 'deal.amount' })).toBe(true)
    expect(hasFactPathInForm(form, { label: 'Missing', source: 'input', path: 'deal.owner' })).toBe(false)
    expect(hasFactPathInForm(form, { label: 'Summary', source: 'output', path: 'summary' })).toBe(true)
    expect(hasFactPathInForm(form, { label: 'Unknown', source: 'output', path: 'nonexistent' })).toBe(false)
  })

  it('validates proposal fact paths against the Caseload roots, traversing arrays by index', () => {
    const form = {
      ...initialCreateForm(),
      resultKind: 'proposal' as const,
      outcomeSchema: buildManagedProposalSchema(
        { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false },
        [],
      ),
      sampleInputText: '{"items":[{"sku":"A-1"}]}',
    }
    const has = (source: 'input' | 'payload' | 'output', path: string) =>
      hasFactPathInForm(form, { label: 'Fact', source, path })

    expect(has('payload', 'options.0.actions.0.payload.amount')).toBe(true)
    expect(has('payload', 'amount')).toBe(false)
    expect(has('payload', 'options.first.actions.0.payload.amount')).toBe(false)
    expect(has('payload', 'options.0.actions.0.payload.missing')).toBe(false)
    expect(has('output', 'proposal.options.0.actions.0.payload.amount')).toBe(true)
    expect(has('output', 'options.0.actions.0.payload.amount')).toBe(false)
    expect(has('input', 'items.0.sku')).toBe(true)
    expect(has('input', 'items.1.sku')).toBe(false)
    expect(has('payload', 'toString')).toBe(false)
    expect(has('payload', 'constructor')).toBe(false)
    expect(has('payload', 'options..0.actions.0.payload.amount')).toBe(false)
    expect(has('payload', 'options.0.actions.0.payload.amount.')).toBe(false)
  })
})
