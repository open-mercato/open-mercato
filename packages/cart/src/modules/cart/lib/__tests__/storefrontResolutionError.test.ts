/** @jest-environment node */
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { isStorefrontResolutionError } from '../storefrontResolutionError'

describe('isStorefrontResolutionError', () => {
  it('recognises the ecommerce refusal class', () => {
    expect(isStorefrontResolutionError(new StorefrontResolutionError(403, 'buyer_out_of_scope'))).toBe(true)
  })

  it('recognises a refusal thrown from another bundle layer by its marker alone', () => {
    const foreign = Object.assign(new Error('[internal] refused'), {
      status: 503,
      code: 'store_misconfigured',
      [Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')]: true,
    })
    expect(isStorefrontResolutionError(foreign)).toBe(true)
  })

  it('rejects errors and values without the marker', () => {
    expect(isStorefrontResolutionError(new Error('[internal] boom'))).toBe(false)
    expect(isStorefrontResolutionError({ status: 403, code: 'buyer_out_of_scope' })).toBe(false)
    expect(isStorefrontResolutionError({ [Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')]: 'yes' })).toBe(false)
    expect(isStorefrontResolutionError(null)).toBe(false)
    expect(isStorefrontResolutionError('buyer_out_of_scope')).toBe(false)
  })
})
