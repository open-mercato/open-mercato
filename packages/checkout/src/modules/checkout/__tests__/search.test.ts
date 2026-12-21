import { resolveReadableEntityTypes } from '@open-mercato/shared/lib/search/entityAccess'
import searchConfig from '../search'
import { CHECKOUT_ENTITY_IDS } from '../lib/constants'

describe('checkout search configuration', () => {
  const { link, template, transaction } = CHECKOUT_ENTITY_IDS
  const lookup = {
    getEntityConfig: (entityId: string) => searchConfig.entities.find((entry) => entry.entityId === entityId),
    getAllEntityConfigs: () => searchConfig.entities,
  }

  it.each([
    { checkoutGrants: ['checkout.view'], readable: [link, template] },
    { checkoutGrants: ['checkout.viewPii'], readable: [] },
    { checkoutGrants: ['checkout.view', 'checkout.viewPii'], readable: [link, template, transaction] },
    { checkoutGrants: ['checkout.*'], readable: [link, template, transaction] },
  ])('restricts searchable checkout entities for grants $checkoutGrants', ({ checkoutGrants, readable }) => {
    const subject = { grantedFeatures: ['search.global', ...checkoutGrants] }

    expect(resolveReadableEntityTypes(lookup, subject)).toEqual(readable)
    expect(resolveReadableEntityTypes(lookup, subject, [transaction])).toEqual(
      readable.includes(transaction) ? [transaction] : [],
    )
  })

  it('indexes the encrypted transaction fields used by the list API', async () => {
    const transaction = searchConfig.entities.find((entry) => entry.entityId === CHECKOUT_ENTITY_IDS.transaction)
    expect(transaction?.fieldPolicy?.searchable).toEqual(['email', 'firstName', 'lastName'])

    const source = await transaction?.buildSource?.({
      record: { email: 'buyer@example.test', firstName: 'Ada', lastName: 'Lovelace' },
      customFields: {},
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(source?.fields).toMatchObject({
      email: 'buyer@example.test',
      first_name: 'Ada',
      last_name: 'Lovelace',
    })
  })
})
