/** @jest-environment node */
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
import { initialCreateForm, type AuthoringCatalogDto } from '../components/authoring/types'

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
          pricing: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2.0 },
        },
        {
          id: 'o3-pro',
          label: 'o3 Pro',
          tags: ['reasoning'],
          inputModalities: ['text'],
          pricing: { inputPerMillionUsd: 20.0, outputPerMillionUsd: 80.0 },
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
    expect(formatUsdEstimate(0.00001)).toBe('<$0.0001')
    expect(formatUsdEstimate(0.0123)).toBe('$0.0123')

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
    expect(breakdown.instructionsCostPerRunUsd!).toBeGreaterThan(0)

    const resolved = resolveEffectiveModelItem(form, sampleCatalog)
    expect(resolved.providerId).toBe('openai')
    expect(resolved.modelId).toBe('gpt-5-mini')
    expect(resolved.item?.id).toBe('gpt-5-mini')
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
})
