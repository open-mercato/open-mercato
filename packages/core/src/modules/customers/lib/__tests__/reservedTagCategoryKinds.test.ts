import { isReservedTagCategoryKind, RESERVED_TAG_CATEGORY_KINDS } from '../reservedTagCategoryKinds'

it('reserves built-in contact types, company types, deal types and relationship health while allowing hyphenated custom categories', () => {
  expect([...RESERVED_TAG_CATEGORY_KINDS].sort()).toEqual([
    'company_contact_types', 'company_relationship_type', 'company_relationship_types',
    'contact_points.company_type', 'contact_points.person_type', 'deal_type', 'deal_types',
    'person_contact_types', 'relationship_health',
  ])
  expect(isReservedTagCategoryKind(' PERSON_CONTACT_TYPES ')).toBe(true)
  expect(isReservedTagCategoryKind(' CONTACT_POINTS.COMPANY_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' DEAL_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' DEAL_TYPES ')).toBe(true)
  expect(isReservedTagCategoryKind(' COMPANY_RELATIONSHIP_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' RELATIONSHIP_HEALTH ')).toBe(true)
  expect(isReservedTagCategoryKind('relationship-health')).toBe(false)
  expect(isReservedTagCategoryKind('company-relationship-types')).toBe(false)
  expect(isReservedTagCategoryKind('deal-types')).toBe(false)
})
