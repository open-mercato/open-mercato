import extensionPoints from '../extension-points'

describe('customer_groups extension points', () => {
  it('declares the Commercial terms CrudForm host with canonical entityId and spotId', () => {
    expect(extensionPoints.moduleId).toBe('customer_groups')
    expect(extensionPoints.hosts.customerGroupTermsForm).toEqual({
      family: 'crud-form',
      entityId: 'customer_groups.customer_group_terms',
      spotId: 'crud-form:customer_groups.customer_group_terms',
      source: 'components/CustomerGroupTermsSection.tsx',
    })
  })
})
