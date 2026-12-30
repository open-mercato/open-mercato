import {
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'

/**
 * Extension hosts exposed by `cart` to other modules.
 *
 * Both detail hosts are consumed directly by `backend/cart/carts/[id]/page.tsx`
 * via `extensionPoints.hosts.<key>.spotId` so module extension facts bind each
 * host (`bound: true`) without duplicating the spot id.
 */
export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'cart',
  hosts: {
    cartHeaderActions: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:cart.cart:header-actions',
      supported: ['render-widget'],
      contextContract: 'cart.detail.v1',
      dataContract: 'cart.detail.v1',
      source: 'backend/cart/carts/[id]/page.tsx',
    }),
    cartSections: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:cart.cart:sections',
      supported: ['render-widget'],
      contextContract: 'cart.detail.v1',
      dataContract: 'cart.detail.v1',
      source: 'backend/cart/carts/[id]/page.tsx',
    }),
  },
})

export default extensionPoints
