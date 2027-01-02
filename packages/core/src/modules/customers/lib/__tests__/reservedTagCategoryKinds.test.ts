import { isReservedTagCategoryKind, RESERVED_TAG_CATEGORY_KINDS } from '../reservedTagCategoryKinds'

it('reserves built-in company types, deal types, relationship health and staff role types while allowing hyphenated custom categories', () => {
  expect([...RESERVED_TAG_CATEGORY_KINDS].sort()).toEqual([
    'company_relationship_type', 'company_relationship_types', 'customer-role-types', 'customer_role_type', 'deal_type', 'deal_types', 'relationship_health',
  ])
  expect(isReservedTagCategoryKind(' DEAL_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' DEAL_TYPES ')).toBe(true)
  expect(isReservedTagCategoryKind(' COMPANY_RELATIONSHIP_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' RELATIONSHIP_HEALTH ')).toBe(true)
  expect(isReservedTagCategoryKind('relationship-health')).toBe(false)
  expect(isReservedTagCategoryKind('company-relationship-types')).toBe(false)
  expect(isReservedTagCategoryKind('deal-types')).toBe(false)
})
