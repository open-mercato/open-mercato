import { normalizeSuggestionQuery, toSuggestionPayload } from '@/lib/suggestions'

const environment = { apiUrl: 'http://api.test', devStoreSlug: null, organizationId: null }

describe('search suggestions', () => {
  it('asks only for queries of two to a hundred characters', () => {
    expect(normalizeSuggestionQuery(null)).toBeNull()
    expect(normalizeSuggestionQuery(' h ')).toBeNull()
    expect(normalizeSuggestionQuery('  hu ')).toBe('hu')
    expect(normalizeSuggestionQuery('x'.repeat(101))).toBeNull()
  })

  it('lists categories before products and links each to its page', () => {
    const payload = toSuggestionPayload({
      products: [
        { id: 'p1', handle: 'huila', title: 'Huila', defaultMediaUrl: '/media/huila.jpg', formattedPrice: '99,00 zł' },
        { id: 'p2', handle: null, title: 'Decaf', defaultMediaUrl: null, formattedPrice: null },
      ],
      categories: [{ id: 'c1', name: 'Coffee', slug: 'coffee' }, { id: 'c2', name: 'Drafts', slug: null }],
      suggestions: [],
      effectiveLocale: 'en',
    }, environment)
    expect(payload.items).toEqual([
      { id: 'category-c1', kind: 'category', label: 'Coffee', href: '/categories/coffee', imageUrl: null, price: null },
      { id: 'product-p1', kind: 'product', label: 'Huila', href: '/products/huila', imageUrl: 'http://api.test/media/huila.jpg', price: '99,00 zł' },
      { id: 'product-p2', kind: 'product', label: 'Decaf', href: '/products/p2', imageUrl: null, price: null },
    ])
  })
})
