import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { mapCartProposalError } from '../cartProposalCommands'

function mapped(error: unknown): { status: number; body: Record<string, unknown> } {
  try {
    mapCartProposalError(error)
  } catch (thrown) {
    expect(isCrudHttpError(thrown)).toBe(true)
    return thrown as { status: number; body: Record<string, unknown> }
  }
  throw new Error('[internal] expected a throw')
}

describe('mapCartProposalError', () => {
  it('passes proposal_empty through with the rejected lines and this module key', () => {
    const rejectedLines = [{ productId: 'p', variantId: null, reason: 'variant_required' }]
    const result = mapped(new CrudHttpError(422, { error: '[internal] proposal_empty', code: 'proposal_empty', rejectedLines }))
    expect(result.status).toBe(422)
    expect(result.body).toEqual({ error: 'assisted_selling.errors.proposal_empty', code: 'proposal_empty', rejectedLines })
  })

  it('keeps the checkout session id of cart_locked and the status of cart_not_active', () => {
    expect(mapped(new CrudHttpError(423, { error: '[internal] cart_locked', code: 'cart_locked', checkoutSessionId: 's1' }))).toEqual(
      expect.objectContaining({ status: 423, body: { error: 'assisted_selling.errors.cart_locked', code: 'cart_locked', checkoutSessionId: 's1' } }),
    )
    expect(mapped(new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: 'converted' }))).toEqual(
      expect.objectContaining({ status: 409, body: { error: 'assisted_selling.errors.cart_not_active', code: 'cart_not_active', status: 'converted' } }),
    )
  })

  it.each([
    [404, { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' }],
    [403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' }],
    [400, { error: 'assisted_selling.errors.invalidInput' }],
  ])('maps a cart %s to this module key', (status, body) => {
    expect(mapped(new CrudHttpError(status, { error: '[internal] cart says no' }))).toEqual(expect.objectContaining({ status, body }))
  })

  it('sends any other cart error and any non-HTTP error to the 500 path', () => {
    const plain = new Error('boom')
    expect(() => mapCartProposalError(plain)).toThrow(plain)
    let thrown: unknown
    try {
      mapCartProposalError(new CrudHttpError(409, { error: '[internal] other', code: 'other' }))
    } catch (error) {
      thrown = error
    }
    expect(isCrudHttpError(thrown)).toBe(false)
    expect((thrown as Error).message).toContain('[internal]')
  })
})
