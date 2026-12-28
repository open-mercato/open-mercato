import { EMPTY_LISTING, appliedFilters, facetLabel, tracksAvailability, usefulOptionFacets, usefulTags, type ListingState } from '@/lib/listing'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import type { StorefrontFacets } from '@/lib/types'

const facets: StorefrontFacets = {
  categories: [],
  tags: [{ slug: 'espresso', label: 'Do espresso', count: 4 }, { slug: 'filter', label: 'Do przelewu', count: 6 }],
  priceRange: { min: 24, max: 169, currencyCode: 'PLN' },
  options: [
    { code: 'mielenie', label: 'mielenie', values: [{ code: 'Ziarna', label: 'Ziarna', count: 10 }, { code: 'Do filtra', label: 'Do filtra', count: 10 }] },
    { code: 'stylist', label: 'stylist', values: [{ code: 'Senior', label: 'Senior', count: 1 }] },
    { code: 'size', label: 'Size', values: [{ code: 'M', label: 'M', count: 2 }, { code: 'L', label: 'L', count: 0 }] },
  ],
  productTypes: [],
  availability: [{ state: 'not_tracked', count: 12 }],
  availabilityScope: 'page',
  total: 12,
}
const labels = { inStock: 'In stock', price: (min: number | null, max: number | null) => `price ${min ?? ''}-${max ?? ''}` }

describe('listing filters', () => {
  it('gives a bare option code a capital letter and leaves a real label alone', () => {
    expect(facetLabel('mielenie', 'mielenie')).toBe('Mielenie')
    expect(facetLabel('roast_level', 'roast_level')).toBe('Roast level')
    expect(facetLabel('size', 'Rozmiar')).toBe('Rozmiar')
  })

  it('keeps only the facets that can still narrow the list, plus any already in use', () => {
    expect(usefulOptionFacets(facets, EMPTY_LISTING).map((option) => option.code)).toEqual(['mielenie'])
    const chosen: ListingState = { ...EMPTY_LISTING, options: { stylist: ['Senior'] } }
    expect(usefulOptionFacets(facets, chosen).map((option) => option.code)).toEqual(['mielenie', 'stylist'])
    expect(usefulTags(facets, EMPTY_LISTING)).toHaveLength(2)
    expect(usefulTags({ ...facets, tags: facets.tags.slice(0, 1) }, EMPTY_LISTING)).toEqual([])
  })

  it('offers the stock filter only when stock is tracked or the filter is on', () => {
    expect(tracksAvailability(facets, EMPTY_LISTING)).toBe(false)
    expect(tracksAvailability({ ...facets, availability: [{ state: 'in_stock', count: 3 }] }, EMPTY_LISTING)).toBe(true)
    expect(tracksAvailability(facets, { ...EMPTY_LISTING, availability: 'in_stock' })).toBe(true)
  })

  it('lists every chosen value with the state that removes it', () => {
    const state: ListingState = { ...EMPTY_LISTING, options: { mielenie: ['Ziarna', 'Do filtra'] }, tagSlugs: ['espresso'], priceMin: 50, priceMax: null, availability: 'in_stock', page: 3 }
    const entries = appliedFilters(state, facets, labels)
    expect(entries.map((entry) => entry.label)).toEqual(['Mielenie: Ziarna', 'Mielenie: Do filtra', 'Do espresso', 'price 50-', 'In stock'])
    expect(entries[0].next.options).toEqual({ mielenie: ['Do filtra'] })
    expect(entries[2].next.tagSlugs).toEqual([])
    expect(entries[3].next).toMatchObject({ priceMin: null, priceMax: null, page: 1 })
    expect(entries[4].next.availability).toBe('all')
    expect(appliedFilters(EMPTY_LISTING, facets, labels)).toEqual([])
  })
})

describe('sized media addresses', () => {
  const environment = readEnvironment({ STOREFRONT_API_URL: 'http://api.test' })

  it('asks the image route for the width it needs and moves file addresses there', () => {
    expect(resolveMediaUrl('/api/attachments/image/11111111-1111-4111-8111-111111111111/a.jpg', environment, 800)).toBe('http://api.test/api/attachments/image/11111111-1111-4111-8111-111111111111/a.jpg?width=800')
    expect(resolveMediaUrl('/api/attachments/file/11111111-1111-4111-8111-111111111111', environment, 1600)).toBe('http://api.test/api/attachments/image/11111111-1111-4111-8111-111111111111?width=1600')
  })

  it('leaves other addresses and unsized requests as they are', () => {
    expect(resolveMediaUrl('/media/guji.jpg', environment, 800)).toBe('http://api.test/media/guji.jpg')
    expect(resolveMediaUrl('https://cdn.test/a.jpg', environment, 800)).toBe('https://cdn.test/a.jpg')
    expect(resolveMediaUrl('/api/attachments/file/11111111-1111-4111-8111-111111111111', environment)).toBe('http://api.test/api/attachments/file/11111111-1111-4111-8111-111111111111')
    expect(resolveMediaUrl(null, environment, 800)).toBeNull()
  })
})
