import {
  buildCategoryCitationLabel,
  buildCategoryHref,
  buildOfferCitationLabel,
  buildOfferHref,
  buildProductCitationLabel,
  buildProductHref,
  buildServiceHref,
  buildVariantCitationLabel,
  buildVariantHref,
} from '../recordLinks'

describe('catalog record links', () => {
  it('builds the same backend URLs the search module resolves', () => {
    expect(buildProductHref('p 1')).toBe('/backend/catalog/products/p%201')
    expect(buildServiceHref('s1')).toBe('/backend/catalog/services/s1/edit')
    expect(buildVariantHref('p1', 'v1')).toBe('/backend/catalog/products/p1/variants/v1')
    expect(buildCategoryHref('c1')).toBe('/backend/catalog/categories/c1/edit')
    expect(buildOfferHref('p1')).toBe('/backend/catalog/products/p1')
  })

  it('returns null when an id is missing', () => {
    expect(buildProductHref(null)).toBeNull()
    expect(buildVariantHref(null, 'v1')).toBeNull()
    expect(buildVariantHref('p1', undefined)).toBeNull()
    expect(buildCategoryHref('')).toBeNull()
    expect(buildOfferHref(null)).toBeNull()
  })

  it('mirrors the presenter title fallbacks for labels', () => {
    expect(buildProductCitationLabel({ title: ' Chair ', sku: 'CH-1' })).toBe('Chair')
    expect(buildProductCitationLabel({ title: '', sku: 'CH-1', handle: 'chair' })).toBe('CH-1')
    expect(buildProductCitationLabel({ handle: 'chair' })).toBe('chair')
    expect(buildProductCitationLabel({ id: 'p1' })).toBeNull()
    expect(buildVariantCitationLabel({ name: null, sku: 'V-1' })).toBe('V-1')
    expect(buildCategoryCitationLabel({ name: '  ', slug: 'chairs' })).toBe('chairs')
  })

  it('appends the channel to offer labels like the search presenter', () => {
    expect(buildOfferCitationLabel({ title: 'Summer offer' })).toBe('Summer offer')
    expect(buildOfferCitationLabel({ title: 'Summer offer', channel_name: 'Web' })).toBe('Summer offer · Web')
    expect(buildOfferCitationLabel({ title: 'Summer offer' }, 'B2B')).toBe('Summer offer · B2B')
    expect(buildOfferCitationLabel({ title: '' })).toBeNull()
  })
})
