import { isReservedTagCategoryKind, RESERVED_TAG_CATEGORY_KINDS } from '../reservedTagCategoryKinds'

it('reserves both underscore spellings and leaves the hyphenated custom category available', () => {
  expect([...RESERVED_TAG_CATEGORY_KINDS].sort()).toEqual(['deal_type', 'deal_types'])
  expect(isReservedTagCategoryKind(' DEAL_TYPE ')).toBe(true)
  expect(isReservedTagCategoryKind(' DEAL_TYPES ')).toBe(true)
  expect(isReservedTagCategoryKind('deal-types')).toBe(false)
})
