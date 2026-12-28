import {
  extractFeatureStrings,
  featureScope,
  featureString,
  hasAllFeatures,
  matchFeature,
} from '../featureMatch'

describe('featureString', () => {
  it('returns raw string entries unchanged', () => {
    expect(featureString('catalog.view')).toBe('catalog.view')
  })

  it('reads the id from structured feature entries', () => {
    expect(featureString({ id: 'catalog.edit', title: 'Edit catalog' })).toBe('catalog.edit')
  })
})

describe('featureScope', () => {
  it('returns the whole feature id when there is no nested segment', () => {
    expect(featureScope('catalog')).toBe('catalog')
  })

  it('returns the top-level scope for nested feature ids', () => {
    expect(featureScope('catalog.products.edit')).toBe('catalog')
    expect(featureScope('catalog.*')).toBe('catalog')
  })
})

describe('extractFeatureStrings', () => {
  it('normalizes mixed feature entry arrays into string ids', () => {
    expect(
      extractFeatureStrings([
        'catalog.view',
        { id: 'sales.edit', module: 'sales', title: 'Edit sales' },
      ]),
    ).toEqual(['catalog.view', 'sales.edit'])
  })
})

describe('matchFeature', () => {
  it('matches exact feature ids', () => {
    expect(matchFeature('catalog.view', 'catalog.view')).toBe(true)
    expect(matchFeature('catalog.view', 'catalog.edit')).toBe(false)
  })

  it('accepts the global wildcard grant', () => {
    expect(matchFeature('catalog.view', '*')).toBe(true)
  })

  it('matches module wildcards against nested features and the bare prefix', () => {
    expect(matchFeature('catalog.products.edit', 'catalog.*')).toBe(true)
    expect(matchFeature('catalog', 'catalog.*')).toBe(true)
  })

  it('does not treat partial prefixes as module matches', () => {
    expect(matchFeature('cataloging.view', 'catalog.*')).toBe(false)
    expect(matchFeature('sales.view', 'catalog.*')).toBe(false)
  })
})

describe('hasAllFeatures', () => {
  it('returns true when no features are required', () => {
    expect(hasAllFeatures([], ['catalog.*'])).toBe(true)
  })

  it('returns false when features are required but none are granted', () => {
    expect(hasAllFeatures(['catalog.view'], [])).toBe(false)
  })

  it('returns true when every required feature is satisfied', () => {
    expect(hasAllFeatures(['catalog.view', 'sales.edit'], ['catalog.*', 'sales.edit'])).toBe(true)
  })

  it('returns false when any required feature is missing', () => {
    expect(hasAllFeatures(['catalog.view', 'sales.edit'], ['catalog.*'])).toBe(false)
  })
})

describe('renamed module feature ids', () => {
  it('matches a legacy feature id against the renamed grant and the other way round', () => {
    expect(matchFeature('sales_invoices_gl_posting.settings.manage', 'ledger_invoices.settings.manage')).toBe(true)
    expect(matchFeature('ledger_invoices.settings.manage', 'sales_invoices_gl_posting.*')).toBe(true)
    expect(hasAllFeatures(['sales_invoices_gl_posting.invoices.post'], ['ledger_invoices.*'])).toBe(true)
    expect(matchFeature('sales_invoices_gl_posting_extra.view', 'ledger_invoices.*')).toBe(false)
  })
})
