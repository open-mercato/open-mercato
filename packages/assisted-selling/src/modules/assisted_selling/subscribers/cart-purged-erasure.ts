import { handleCartPurgedErasure } from '../lib/erasureSubscribers'

export const metadata = {
  event: 'cart.cart.purged',
  persistent: true,
  id: 'assisted_selling:cart-purged-erasure',
}

export default handleCartPurgedErasure
