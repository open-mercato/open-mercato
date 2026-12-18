import type { EntityManager } from '@mikro-orm/postgresql'
import {
  availableKeySet,
  listEffectiveCatalog,
  listModelHistory,
  listProviderModels,
  toCatalogItem,
  unpricedProviderModels,
} from '../lib/pricing/catalogService'
import { pricingCatalogQuerySchema, pricingOverrideCreateSchema } from '../data/validators'
import type { PriceSchedule } from '../lib/pricing/types'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
}))

const schedule: PriceSchedule = {
  id: 'litellm:openai/gpt-6.1-sol@2026-12-01',
  provider: 'openai',
  model: 'gpt-6.1-sol',
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  source: 'litellm',
  currency: 'USD',
  rules: [
    { meter: 'input', usdPerMillion: '2' },
    { meter: 'cache_read', usdPerMillion: '0.1' },
    { meter: 'output', usdPerMillion: '10' },
    { meter: 'input', usdPerMillion: '4', when: { minPromptTokens: 272_000 } },
    { meter: 'output', usdPerMillion: '5', when: { serviceTier: 'batch' } },
  ],
}

describe('pricing catalog', () => {
  it('shows the standard-tier rates and flags tiered prices', () => {
    const item = toCatalogItem(schedule, true, null)
    expect(item).toMatchObject({
      key: 'openai/gpt-6.1-sol',
      inputPer1M: '2',
      cachedInputPer1M: '0.1',
      cacheWritePer1M: null,
      outputPer1M: '10',
      hasContextTiers: true,
      hasServiceTiers: true,
      available: true,
    })
  })

  it('lists models from configured providers only and never throws on provider failure', async () => {
    const previousOpenAi = process.env.OPENAI_API_KEY
    const previousAnthropic = process.env.ANTHROPIC_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    delete process.env.ANTHROPIC_API_KEY
    try {
      const ok = await listProviderModels({
        refresh: true,
        fetchImpl: (async () => new Response(JSON.stringify({ data: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.1-mini' }] }), { status: 200 })) as typeof fetch,
      })
      expect(ok).toEqual([expect.objectContaining({ provider: 'openai', models: ['gpt-6.1-mini', 'gpt-6.1-sol'], error: null })])
      expect(availableKeySet(ok).has('openai/gpt-6.1-sol')).toBe(true)

      const failed = await listProviderModels({ refresh: true, fetchImpl: (async () => new Response('nope', { status: 401 })) as typeof fetch })
      expect(failed).toEqual([expect.objectContaining({ provider: 'openai', models: [], error: 'http_401' })])

      const unreachable = await listProviderModels({ refresh: true, fetchImpl: (async () => { throw new Error('down') }) as typeof fetch })
      expect(unreachable[0]?.error).toBe('unreachable')
    } finally {
      if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousOpenAi
      if (previousAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = previousAnthropic
    }
  })
})

describe('dated provider model ids', () => {
  const listings = [{ provider: 'openai', models: ['gpt-4.1-2025-04-14', 'gpt-4o-mini-transcribe'], error: null, fetchedAt: '2026-12-10T00:00:00.000Z' }]

  it('counts a dated snapshot as serving its base model', () => {
    expect(availableKeySet(listings).has('openai/gpt-4.1')).toBe(true)
  })

  it('does not report a dated snapshot as unpriced when its base model has a price', () => {
    expect(unpricedProviderModels(listings, [{ model: 'gpt-4.1' }])).toEqual([{ provider: 'openai', model: 'gpt-4o-mini-transcribe' }])
  })
})

describe('pricing validators', () => {
  it('parses catalog boolean filters strictly', () => {
    expect(pricingCatalogQuerySchema.parse({ onlyUsed: 'false', refresh: 'true' })).toMatchObject({ onlyUsed: false, refresh: true })
    expect(pricingCatalogQuerySchema.safeParse({ onlyUsed: 'maybe' }).success).toBe(false)
  })

  it('requires standard input and output rates on an override', () => {
    const base = { provider: 'openai', model: 'gpt-6.1-sol' }
    expect(pricingOverrideCreateSchema.safeParse({ ...base, rules: [{ meter: 'input', usdPerMillion: '1.5' }] }).success).toBe(false)
    expect(
      pricingOverrideCreateSchema.safeParse({
        ...base,
        rules: [
          { meter: 'input', usdPerMillion: '1.5' },
          { meter: 'output', usdPerMillion: '6' },
        ],
      }).success,
    ).toBe(true)
    expect(
      pricingOverrideCreateSchema.safeParse({
        ...base,
        rules: [
          { meter: 'input', usdPerMillion: '-1' },
          { meter: 'output', usdPerMillion: '6' },
        ],
      }).success,
    ).toBe(false)
  })
})

describe('pricing catalog organization isolation', () => {
  it('scopes effective catalog and model history overrides to the requested organization', async () => {
    const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const findMock = findWithDecryption as jest.Mock
    findMock.mockReset()

    const tenantId = '11111111-1111-4111-8111-111111111111'
    const orgA = '22222222-2222-4222-8222-222222222222'
    const orgB = '33333333-3333-4333-8333-333333333333'
    const rows = [
      {
        id: 'override-org-a',
        tenantId,
        organizationId: orgA,
        provider: 'openai',
        model: 'gpt-custom',
        source: 'override',
        effectiveFrom: new Date('2026-12-01T00:00:00.000Z'),
        currency: 'USD',
        rules: [
          { meter: 'input', usdPerMillion: '1' },
          { meter: 'output', usdPerMillion: '2' },
        ],
        contextWindow: null,
        notes: 'org A custom',
        deletedAt: null,
      },
      {
        id: 'override-org-b',
        tenantId,
        organizationId: orgB,
        provider: 'openai',
        model: 'gpt-custom',
        source: 'override',
        effectiveFrom: new Date('2026-12-05T00:00:00.000Z'),
        currency: 'USD',
        rules: [
          { meter: 'input', usdPerMillion: '9' },
          { meter: 'output', usdPerMillion: '18' },
        ],
        contextWindow: null,
        notes: 'org B custom',
        deletedAt: null,
      },
    ]
    findMock.mockResolvedValue(rows)
    const em = {} as EntityManager

    const catalogA = await listEffectiveCatalog(em, tenantId, { models: ['gpt-custom'] }, new Set(), orgA)
    expect(catalogA).toHaveLength(1)
    expect(catalogA[0]).toMatchObject({ pricingVersionId: 'override-org-a', inputPer1M: '1' })
    expect(findMock.mock.calls[0][2]).toMatchObject({
      $or: [
        { tenantId: null },
        { tenantId, source: 'override', $or: [{ organizationId: orgA }, { organizationId: null }] },
      ],
    })

    findMock.mockClear()
    const historyA = await listModelHistory(em, tenantId, 'openai', 'gpt-custom', orgA)
    expect(historyA.map((entry) => entry.id)).toEqual(['override-org-a'])
    expect(findMock.mock.calls[0][2]).toMatchObject({
      $or: [
        { tenantId: null },
        { tenantId, source: 'override', $or: [{ organizationId: orgA }, { organizationId: null }] },
      ],
    })
  })
})
