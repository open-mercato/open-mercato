import { priceCreateSchema, priceKindCreateSchema, priceKindUpdateSchema, priceUpdateSchema } from '../validators'

const scope = {
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

const basePrice = {
  ...scope,
  productId: '44444444-4444-4444-8444-444444444444',
  currencyCode: 'USD',
  priceKindId: '55555555-5555-4555-8555-555555555555',
}

describe('price validity window clearing', () => {
  it.each([null, ''])('maps %j to null instead of the epoch date on update', (empty) => {
    const result = priceUpdateSchema.safeParse({
      id: '66666666-6666-4666-8666-666666666666',
      ...scope,
      startsAt: empty,
      endsAt: empty,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.startsAt).toBeNull()
      expect(result.data.endsAt).toBeNull()
    }
  })

  it('still coerces ISO strings to dates and rejects garbage', () => {
    const ok = priceCreateSchema.safeParse({ ...basePrice, startsAt: '2026-01-01T00:00:00.000Z' })
    expect(ok.success && ok.data.startsAt instanceof Date).toBe(true)
    expect(priceCreateSchema.safeParse({ ...basePrice, endsAt: 'not-a-date' }).success).toBe(false)
  })
})

describe('price cross-field validators', () => {
  it('accepts a full payload with a quantity tier and validity window', () => {
    const result = priceCreateSchema.safeParse({
      ...basePrice,
      minQuantity: 10,
      maxQuantity: 50,
      unitPriceNet: '9.99',
      startsAt: '2026-01-01T00:00:00.000Z',
      endsAt: '2026-12-31T00:00:00.000Z',
    })
    expect(result.success).toBe(true)
  })

  it('allows an open-ended maxQuantity ("and above")', () => {
    const result = priceCreateSchema.safeParse({
      ...basePrice,
      minQuantity: 10,
    })
    expect(result.success).toBe(true)
  })

  it('allows an open-ended endsAt (no expiry)', () => {
    const result = priceCreateSchema.safeParse({
      ...basePrice,
      startsAt: '2026-01-01T00:00:00.000Z',
    })
    expect(result.success).toBe(true)
  })

  it('rejects maxQuantity below minQuantity on create and update', () => {
    const createResult = priceCreateSchema.safeParse({
      ...basePrice,
      minQuantity: 10,
      maxQuantity: 5,
    })
    expect(createResult.success).toBe(false)
    if (!createResult.success) {
      expect(createResult.error.issues[0]?.path).toEqual(['maxQuantity'])
    }

    const updateResult = priceUpdateSchema.safeParse({
      id: '66666666-6666-4666-8666-666666666666',
      minQuantity: 10,
      maxQuantity: 5,
    })
    expect(updateResult.success).toBe(false)
  })

  it('rejects endsAt before startsAt on create and update', () => {
    const createResult = priceCreateSchema.safeParse({
      ...basePrice,
      startsAt: '2026-12-31T00:00:00.000Z',
      endsAt: '2026-01-01T00:00:00.000Z',
    })
    expect(createResult.success).toBe(false)
    if (!createResult.success) {
      expect(createResult.error.issues[0]?.path).toEqual(['endsAt'])
    }

    const updateResult = priceUpdateSchema.safeParse({
      id: '66666666-6666-4666-8666-666666666666',
      startsAt: '2026-12-31T00:00:00.000Z',
      endsAt: '2026-01-01T00:00:00.000Z',
    })
    expect(updateResult.success).toBe(false)
  })

  it('still allows partial updates that touch neither quantity nor date fields', () => {
    const result = priceUpdateSchema.safeParse({
      id: '66666666-6666-4666-8666-666666666666',
      unitPriceNet: '12.50',
    })
    expect(result.success).toBe(true)
  })
})

describe('price customer group clearing', () => {
  const priceId = '66666666-6666-4666-8666-666666666666'
  const groupId = '88888888-8888-4888-8888-888888888888'

  it('accepts customerGroupId: null on update so a deleted or unwanted group can be cleared', () => {
    const result = priceUpdateSchema.safeParse({
      id: priceId,
      customerGroupId: null,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.customerGroupId).toBeNull()
    }
  })

  it('keeps customerGroupId optional and validates UUIDs on update', () => {
    const omitted = priceUpdateSchema.safeParse({ id: priceId })
    expect(omitted.success).toBe(true)
    if (omitted.success) {
      expect(omitted.data).not.toHaveProperty('customerGroupId')
    }

    const withUuid = priceUpdateSchema.safeParse({ id: priceId, customerGroupId: groupId })
    expect(withUuid.success).toBe(true)
    if (withUuid.success) {
      expect(withUuid.data.customerGroupId).toBe(groupId)
    }

    expect(priceUpdateSchema.safeParse({ id: priceId, customerGroupId: '' }).success).toBe(false)
    expect(priceUpdateSchema.safeParse({ id: priceId, customerGroupId: 'not-a-uuid' }).success).toBe(false)
  })
})

describe('price kind update schema', () => {
  const priceKindId = '77777777-7777-4777-8777-777777777777'

  it('leaves displayMode out when a partial update omits it', () => {
    const parsed = priceKindUpdateSchema.parse({ id: priceKindId, title: 'Renamed' })
    expect(parsed).toEqual({ id: priceKindId, title: 'Renamed' })
    expect(parsed).not.toHaveProperty('displayMode')
  })

  it('keeps an explicit displayMode and still validates it', () => {
    expect(priceKindUpdateSchema.parse({ id: priceKindId, displayMode: 'including-tax' }).displayMode).toBe(
      'including-tax',
    )
    expect(priceKindUpdateSchema.safeParse({ id: priceKindId, displayMode: 'bogus' }).success).toBe(false)
  })

  it('keeps the excluding-tax default on create', () => {
    const parsed = priceKindCreateSchema.parse({ ...scope, code: 'regular', title: 'Regular' })
    expect(parsed.displayMode).toBe('excluding-tax')
  })
})
