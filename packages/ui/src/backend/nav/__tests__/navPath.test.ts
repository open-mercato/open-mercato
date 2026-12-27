import { isNavPathActive } from '../navPath'

describe('isNavPathActive', () => {
  it.each([
    ['the page itself', '/backend/orders', '/backend/orders'],
    ['a page below it', '/backend/orders/42/edit', '/backend/orders'],
    ['a prefix written with a trailing slash', '/backend/profile/password', '/backend/profile/'],
    ['the versioned detail page of a list', '/backend/customers/people-v2/42', '/backend/customers/people'],
    ['a versioned page without a sub-path', '/backend/customers/people-v2', '/backend/customers/people'],
  ])('matches %s', (_case, pathname, href) => {
    expect(isNavPathActive(pathname, href)).toBe(true)
  })

  it.each([
    ['a different segment sharing the text prefix', '/backend/orders-archive', '/backend/orders'],
    ['a page below such a segment', '/backend/orders-archive/42', '/backend/orders'],
    ['a longer word', '/backend/ordersets', '/backend/orders'],
    ['a suffix that only starts like a version', '/backend/orders-v2x', '/backend/orders'],
    ['a parent page', '/backend', '/backend/orders'],
    ['an empty href', '/backend/orders', ''],
    ['a missing href', '/backend/orders', undefined],
    ['a missing pathname', null, '/backend/orders'],
  ])('does not match %s', (_case, pathname, href) => {
    expect(isNavPathActive(pathname, href)).toBe(false)
  })
})
