import { formatPricePer1M, matchCatalogItem } from '../components/costs/useEffectiveModel'

const items = [
  { provider: 'openai', model: 'gpt-6.1', id: 'base' },
  { provider: 'openai', model: 'gpt-6.1-sol', id: 'sol' },
  { provider: 'anthropic', model: 'claude-haiku-4-5', id: 'haiku' },
]

describe('effective model price lookup', () => {
  it('prefers the exact provider and model', () => {
    expect(matchCatalogItem(items, 'openai', 'gpt-6.1-sol')?.id).toBe('sol')
  })

  it('treats a dated model id as an alias of its catalog entry', () => {
    expect(matchCatalogItem(items, 'anthropic', 'claude-haiku-4-5-20251001')?.id).toBe('haiku')
    expect(matchCatalogItem(items, 'openai', 'gpt-6.1-2026-11-01')?.id).toBe('base')
  })

  it('does not cross providers or guess a prefix match', () => {
    expect(matchCatalogItem(items, 'anthropic', 'gpt-6.1-sol')).toBeNull()
    expect(matchCatalogItem(items, 'openai', 'gpt-6.1-mini')).toBeNull()
  })

  it('formats per-1M prices and rejects non-numeric values', () => {
    expect(formatPricePer1M('2', 'USD', 'en')).toBe('$2.00')
    expect(formatPricePer1M('0.075', 'USD', 'en')).toBe('$0.075')
    expect(formatPricePer1M(null, 'USD', 'en')).toBeNull()
    expect(formatPricePer1M('abc', 'USD', 'en')).toBeNull()
  })
})
