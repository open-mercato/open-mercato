import { orderCreateSchema, orderUpdateSchema, quoteCreateSchema } from '../validators'

const base = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  currencyCode: 'EUR',
  lines: [{ currencyCode: 'EUR', quantity: 1, name: 'Line', unitPriceNet: 10, unitPriceGross: 10 }],
}

describe('suppressStaffNotification', () => {
  it('is an optional boolean on orderCreateSchema', () => {
    expect(orderCreateSchema.parse(base).suppressStaffNotification).toBeUndefined()
    expect(orderCreateSchema.parse({ ...base, suppressStaffNotification: true }).suppressStaffNotification).toBe(true)
    expect(orderCreateSchema.safeParse({ ...base, suppressStaffNotification: 'yes' }).success).toBe(false)
  })

  it('is dropped by orderUpdateSchema: the deferral is decided once, at create', () => {
    const parsed = orderUpdateSchema.parse({ id: '33333333-3333-4333-8333-333333333333', suppressStaffNotification: true })

    expect(parsed).not.toHaveProperty('suppressStaffNotification')
  })

  it('does not exist on quotes', () => {
    expect(quoteCreateSchema.parse({ ...base, suppressStaffNotification: true })).not.toHaveProperty('suppressStaffNotification')
  })
})
