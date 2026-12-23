import {
  ACCESS_FIELD_QUERY_DENIED_CODE,
  AccessFieldQueryDeniedError,
  isAccessFieldQueryDeniedError,
  resolveAccessFieldQueryDeniedCode,
} from '../errors'

describe('AccessFieldQueryDeniedError provider code', () => {
  test('keeps the default code when no provider code is given', () => {
    const error = new AccessFieldQueryDeniedError('customers:customer_deal', ['value_amount'])
    expect(error.code).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
    expect(error.providerCode).toBeUndefined()
    expect(error.fields).toEqual(['value_amount'])
    expect(resolveAccessFieldQueryDeniedCode(error)).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
  })

  test('carries a provider code without changing the stable error code', () => {
    const error = new AccessFieldQueryDeniedError('customers:customer_deal', ['value_amount'], { providerCode: 'FIELD_POLICY_DENIED' })
    expect(error.code).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
    expect(error.providerCode).toBe('FIELD_POLICY_DENIED')
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
    expect(resolveAccessFieldQueryDeniedCode(error)).toBe('FIELD_POLICY_DENIED')
  })

  test('ignores an empty provider code', () => {
    const error = new AccessFieldQueryDeniedError('customers:customer_deal', [], { providerCode: '' })
    expect(resolveAccessFieldQueryDeniedCode(error)).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
  })
})
