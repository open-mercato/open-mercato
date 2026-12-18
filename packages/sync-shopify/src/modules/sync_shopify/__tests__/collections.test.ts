import { appendCategoryId, CATALOG_CATEGORY_ASSIGNMENT_LIMIT, plainTextFromHtml } from '../lib/collections'

describe('plainTextFromHtml', () => {
  it('strips tags and collapses whitespace', () => {
    expect(plainTextFromHtml('<p>Summer &amp; sale</p>')).toBe('Summer & sale')
  })

  it('returns null for empty markup', () => {
    expect(plainTextFromHtml('<p> </p>')).toBeNull()
    expect(plainTextFromHtml(null)).toBeNull()
  })
})

describe('appendCategoryId', () => {
  it('appends a category that is not already assigned', () => {
    expect(appendCategoryId(['a'], 'b')).toEqual({ ids: ['a', 'b'], added: true, overflow: false })
  })

  it('leaves an existing assignment unchanged', () => {
    expect(appendCategoryId(['a', 'b'], 'b')).toEqual({ ids: ['a', 'b'], added: false, overflow: false })
  })

  it('refuses to exceed the catalog assignment limit', () => {
    const existing = Array.from({ length: CATALOG_CATEGORY_ASSIGNMENT_LIMIT }, (_, index) => `cat-${index}`)
    const result = appendCategoryId(existing, 'extra')
    expect(result.added).toBe(false)
    expect(result.overflow).toBe(true)
    expect(result.ids).toEqual(existing)
  })
})
