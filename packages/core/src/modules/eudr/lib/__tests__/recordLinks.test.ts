import {
  buildCatalogProductCitationLabel,
  buildCatalogProductHref,
  buildEudrEvidenceSubmissionCitationLabel,
  buildEudrEvidenceSubmissionHref,
  buildEudrPlotHref,
  buildEudrStatementCitationLabel,
  buildEudrStatementHref,
} from '../recordLinks'

describe('eudr record links', () => {
  it('builds the record hrefs used by search', () => {
    expect(buildEudrStatementHref('s 1')).toBe('/backend/eudr/statements/s%201')
    expect(buildEudrPlotHref('p-1')).toBe('/backend/eudr/plots/p-1')
    expect(buildEudrEvidenceSubmissionHref('e-1')).toBe('/backend/eudr/evidence-submissions/e-1')
    expect(buildCatalogProductHref('prod-1')).toBe('/backend/catalog/products/prod-1')
    expect(buildEudrStatementHref(null)).toBeNull()
    expect(buildCatalogProductHref('  ')).toBeNull()
  })

  it('mirrors the search presenter titles', () => {
    expect(buildEudrStatementCitationLabel({ title: ' Cocoa Q4 ' })).toBe('Cocoa Q4')
    expect(buildEudrStatementCitationLabel({})).toBeNull()
    expect(buildEudrEvidenceSubmissionCitationLabel({ batch_number: 'B-7' }, 'Evidence submission')).toBe('Evidence submission B-7')
    expect(
      buildEudrEvidenceSubmissionCitationLabel({ supplierSnapshot: { displayName: 'Acme Farms' } }, 'Evidence submission'),
    ).toBe('Acme Farms')
    expect(buildEudrEvidenceSubmissionCitationLabel({}, 'Evidence submission')).toBeNull()
    expect(buildCatalogProductCitationLabel({ title: 'Cocoa beans', sku: 'CB-1' })).toBe('Cocoa beans')
    expect(buildCatalogProductCitationLabel({ title: null, sku: 'CB-1' })).toBe('CB-1')
    expect(buildCatalogProductCitationLabel({ handle: 'cocoa' })).toBe('cocoa')
  })
})
