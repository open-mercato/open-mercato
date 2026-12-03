import {
  buildCompanyCitationLabel,
  buildCompanyHref,
  buildCustomerHref,
  buildDealCitationLabel,
  buildDealEditHref,
  buildDealHref,
  buildPersonCitationLabel,
  buildPersonHref,
} from '../recordLinks'

describe('customers record links', () => {
  it('builds the same customer URLs as search', () => {
    expect(buildPersonHref('p 1')).toBe('/backend/customers/people-v2/p%201')
    expect(buildCompanyHref('c-1')).toBe('/backend/customers/companies-v2/c-1')
    expect(buildCustomerHref(null, 'x')).toBe('/backend/customers/companies-v2/x')
    expect(buildCustomerHref('person', null)).toBeNull()
  })

  it('builds deal URLs', () => {
    expect(buildDealHref('d/1')).toBe('/backend/customers/deals/d%2F1')
    expect(buildDealEditHref('d-1')).toBe('/backend/customers/deals/d-1/edit')
    expect(buildDealHref(null)).toBeNull()
    expect(buildDealEditHref(undefined)).toBeNull()
  })

  it('labels a person by display name, preferred name, then first and last name', () => {
    expect(buildPersonCitationLabel({ display_name: 'Jan K.', preferredName: 'Janek', firstName: 'Jan' })).toBe('Jan K.')
    expect(buildPersonCitationLabel({ preferred_name: 'Janek', first_name: 'Jan' })).toBe('Janek')
    expect(buildPersonCitationLabel({ first_name: 'Jan', lastName: 'Kowalski' })).toBe('Jan Kowalski')
    expect(buildPersonCitationLabel({ last_name: 'Kowalski' })).toBe('Kowalski')
    expect(buildPersonCitationLabel({})).toBeNull()
    expect(buildPersonCitationLabel(null)).toBeNull()
  })

  it('labels a company by display name, brand name, legal name, then domain', () => {
    expect(buildCompanyCitationLabel({ displayName: 'Acme', brand_name: 'Brand' })).toBe('Acme')
    expect(buildCompanyCitationLabel({ brand_name: 'Brand', legal_name: 'Legal' })).toBe('Brand')
    expect(buildCompanyCitationLabel({ legal_name: 'Legal', domain: 'acme.test' })).toBe('Legal')
    expect(buildCompanyCitationLabel({ domain: 'acme.test' })).toBe('acme.test')
    expect(buildCompanyCitationLabel({ brandName: 'Camel brand' })).toBe('Camel brand')
    expect(buildCompanyCitationLabel(undefined)).toBeNull()
  })

  it('labels a deal by its trimmed title', () => {
    expect(buildDealCitationLabel({ title: '  Big deal ' })).toBe('Big deal')
    expect(buildDealCitationLabel({ title: '   ' })).toBeNull()
    expect(buildDealCitationLabel({ title: 5 })).toBeNull()
  })
})
