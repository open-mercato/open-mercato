import { isReservedTagCategoryKind, RESERVED_TAG_CATEGORY_KINDS } from '../reservedTagCategoryKinds'

it('reserves built-in company and deal types while allowing hyphenated custom categories', () => {
  expect([...RESERVED_TAG_CATEGORY_KINDS].sort()).toEqual([
    'company_relationship_type', 'company_relationship_types', 'deal_type', 'deal_types',
  ])
  expect(isReservedTagCategoryKind(' DEAL_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' DEAL_TYPES ')).toBe(true)
  expect(isReservedTagCategoryKind(' COMPANY_RELATIONSHIP_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind('company-relationship-types')).toBe(false)
  expect(isReservedTagCategoryKind('deal-types')).toBe(false)
})
