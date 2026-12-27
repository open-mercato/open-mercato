import extensionPoints from '../extension-points'

describe('cart extension points', () => {
  it('declares the cart detail header-actions and sections hosts with canonical spotIds', () => {
    expect(extensionPoints.moduleId).toBe('cart')
    expect(extensionPoints.hosts.cartHeaderActions).toEqual({
      family: 'detail',
      spotId: 'detail:cart.cart:header-actions',
      supported: ['render-widget'],
      contextContract: 'cart.detail.v1',
      dataContract: 'cart.detail.v1',
      source: 'backend/cart/carts/[id]/page.tsx',
    })
    expect(extensionPoints.hosts.cartSections).toEqual({
      family: 'detail',
      spotId: 'detail:cart.cart:sections',
      supported: ['render-widget'],
      contextContract: 'cart.detail.v1',
      dataContract: 'cart.detail.v1',
      source: 'backend/cart/carts/[id]/page.tsx',
    })
  })
})
