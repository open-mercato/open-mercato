import { z } from 'zod'
import {
  assertExactCustomAmountRange,
  checkoutSessionCancelSchema,
  checkoutSessionCreateSchema,
  checkoutSessionDeliverySelectSchema,
  checkoutSessionPaymentSelectSchema,
  checkoutSessionStepSchema,
  checkoutSessionUpdateSchema,
  checkoutLinkCartTemplateLineSchema,
  checkoutLinkCartTemplateLinesSchema,
  createLinkSchema,
  createTemplateSchema,
  priceListItemSchema,
  publicSubmitSchema,
  updateLinkSchema,
  updateTemplateSchema,
  withSimpleCheckoutPricingDefault,
} from '../validators'

const TEMPLATE_ID = '020b29c5-db01-4ee3-8080-1d9b185c5e29'

describe('checkout validators', () => {
  test.each(['not-an-address', 'buyer@example.com\r\nAnother line', ['buyer@example.com'], 123])('rejects invalid submitted email %p even without a field schema', (email) => {
    expect(publicSubmitSchema.safeParse({ customerData: { email } }).success).toBe(false)
  })

  test.each(['firstName', 'lastName'])('bounds submitted %s at 100 characters and localizes non-string types', (key) => {
    expect(publicSubmitSchema.safeParse({ customerData: { [key]: 'a'.repeat(101) } }).success).toBe(false)
    expect(publicSubmitSchema.safeParse({ customerData: { [key]: 'a'.repeat(100) } }).success).toBe(true)
    const nonStringResult = publicSubmitSchema.safeParse({ customerData: { [key]: 123 } })
    expect(nonStringResult.success).toBe(false)
    if (!nonStringResult.success) {
      expect(nonStringResult.error.issues[0]?.message).toBe('checkout.payPage.validation.invalidName')
    }
  })

  test('normalizes payer details while retaining custom fields for the link-specific allowlist', () => {
    expect(publicSubmitSchema.parse({ customerData: {
      email: ' buyer@example.com ', firstName: ' Buyer ', custom: true,
    } }).customerData).toEqual({ email: 'buyer@example.com', firstName: 'Buyer', custom: true })
    expect(publicSubmitSchema.parse({ customerData: { email: ' ' } }).customerData.email).toBeNull()
  })
  test('createTemplateSchema accepts payloads that omit optional normalized fields', () => {
    const result = createTemplateSchema.parse({
      name: 'QA template',
      pricingMode: 'fixed',
      fixedPriceAmount: 49.99,
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
    })

    expect(result.logoUrl).toBeUndefined()
    expect(result.customFieldsetCode).toBeUndefined()
    expect(result.successTitle).toBeUndefined()
    expect(result.password).toBeUndefined()
  })

  test('createLinkSchema accepts payloads that omit optional normalized fields including slug', () => {
    const result = createLinkSchema.parse({
      name: 'QA link',
      pricingMode: 'fixed',
      fixedPriceAmount: 49.99,
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
    })

    expect(result.logoUrl).toBeUndefined()
    expect(result.slug).toBeUndefined()
    expect(result.password).toBeUndefined()
  })

  test('createLinkSchema normalizes blank optional strings after zod preprocessing', () => {
    const result = createLinkSchema.parse({
      name: 'QA link',
      pricingMode: 'fixed',
      fixedPriceAmount: 49.99,
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
      slug: '   ',
      password: '',
    })

    expect(result.slug).toBeNull()
    expect(result.password).toBeNull()
  })

  test('updateTemplateSchema rejects a cleared gatewayProviderKey', () => {
    expect(() =>
      updateTemplateSchema.parse({
        id: TEMPLATE_ID,
        name: 'Consulting Fee',
        pricingMode: 'fixed',
        fixedPriceAmount: 49.99,
        fixedPriceCurrencyCode: 'USD',
        gatewayProviderKey: null,
      }),
    ).toThrow()

    expect(() =>
      updateTemplateSchema.parse({
        id: TEMPLATE_ID,
        name: 'Consulting Fee',
        pricingMode: 'fixed',
        fixedPriceAmount: 49.99,
        fixedPriceCurrencyCode: 'USD',
        gatewayProviderKey: '   ',
      }),
    ).toThrow()
  })

  test('updateTemplateSchema accepts edits that omit gatewayProviderKey', () => {
    const result = updateTemplateSchema.parse({
      id: TEMPLATE_ID,
      name: 'Consulting Fee renamed',
    })

    expect(Object.prototype.hasOwnProperty.call(result, 'gatewayProviderKey')).toBe(false)
  })

  test('updateLinkSchema accepts a null gatewayProviderKey (issue #2505)', () => {
    const result = updateLinkSchema.parse({
      id: TEMPLATE_ID,
      name: 'Consulting Fee link',
      pricingMode: 'fixed',
      fixedPriceAmount: 49.99,
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: null,
    })

    expect(result.gatewayProviderKey).toBeNull()
  })

  test.each([
    ['updateLinkSchema', updateLinkSchema],
    ['updateTemplateSchema', updateTemplateSchema],
  ])('%s leaves omitted defaulted fields out of a partial update (issue #7127)', (_name, schema) => {
    const result = schema.parse({ id: TEMPLATE_ID, logoAttachmentId: null })

    expect(result).toStrictEqual({ id: TEMPLATE_ID, logoAttachmentId: null })
  })

  test.each([
    ['updateLinkSchema', updateLinkSchema],
    ['updateTemplateSchema', updateTemplateSchema],
  ])('%s still honours explicitly sent defaulted fields', (_name, schema) => {
    const result = schema.parse({ id: TEMPLATE_ID, themeMode: 'dark', sendStartEmail: false })

    expect(result).toStrictEqual({ id: TEMPLATE_ID, themeMode: 'dark', sendStartEmail: false })
  })

  test('createTemplateSchema still rejects a null gatewayProviderKey', () => {
    expect(() =>
      createTemplateSchema.parse({
        name: 'QA template',
        pricingMode: 'fixed',
        fixedPriceAmount: 49.99,
        fixedPriceCurrencyCode: 'USD',
        gatewayProviderKey: null,
      }),
    ).toThrow()
  })

  test('assertExactCustomAmountRange rejects a min above max that differs only beyond float precision', () => {
    let caught: unknown = null
    try {
      assertExactCustomAmountRange({
        pricingMode: 'custom_amount',
        customAmountMinExact: '1.000000000000000002',
        customAmountMaxExact: '1.000000000000000001',
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(z.ZodError)
    expect((caught as z.ZodError).issues).toEqual([
      expect.objectContaining({
        code: 'custom',
        message: 'checkout.validation.customAmount.range',
        path: ['customAmountMax'],
      }),
    ])
  })

  test('assertExactCustomAmountRange accepts ordered, equal, partial or non custom amount ranges', () => {
    expect(() => assertExactCustomAmountRange({
      pricingMode: 'custom_amount',
      customAmountMinExact: '1.000000000000000001',
      customAmountMaxExact: '1.000000000000000002',
    })).not.toThrow()
    expect(() => assertExactCustomAmountRange({
      pricingMode: 'custom_amount',
      customAmountMinExact: '1.000000000000000001',
      customAmountMaxExact: '1.0000000000000000010',
    })).not.toThrow()
    expect(() => assertExactCustomAmountRange({
      pricingMode: 'custom_amount',
      customAmountMinExact: '1.000000000000000002',
    })).not.toThrow()
    expect(() => assertExactCustomAmountRange({
      pricingMode: 'fixed',
      customAmountMinExact: '1.000000000000000002',
      customAmountMaxExact: '1.000000000000000001',
    })).not.toThrow()
  })

  describe('money fields beyond the decimal size caps', () => {
    const oversizedValues = [1e305, '1e305', `0.${'1'.repeat(1001)}`]
    const fixedTemplate = {
      name: 'QA template',
      pricingMode: 'fixed' as const,
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
    }

    test.each(['fixedPriceAmount', 'fixedPriceOriginalAmount', 'customAmountMin', 'customAmountMax'] as const)(
      'createTemplateSchema rejects an oversized %s instead of storing 0',
      (field) => {
        for (const value of oversizedValues) {
          const result = createTemplateSchema.safeParse({ ...fixedTemplate, fixedPriceAmount: 10, [field]: value })
          expect(result.success).toBe(false)
          if (!result.success) {
            expect(result.error.issues).toEqual(expect.arrayContaining([
              expect.objectContaining({ path: [field], message: 'checkout.validation.common.invalidNumber' }),
            ]))
          }
        }
      },
    )

    test('priceListItemSchema rejects an oversized amount and keeps coercing in-range values', () => {
      const item = { id: 'general', description: 'General admission', currencyCode: 'USD' }
      for (const value of oversizedValues) {
        expect(priceListItemSchema.safeParse({ ...item, amount: value }).success).toBe(false)
      }
      expect(priceListItemSchema.parse({ ...item, amount: '25.125' }).amount).toBe(25.125)
      expect(priceListItemSchema.parse({ ...item, amount: null }).amount).toBe(0)
    })

    test('publicSubmitSchema rejects an oversized amount and keeps a null amount for fixed pricing', () => {
      for (const value of oversizedValues) {
        expect(publicSubmitSchema.safeParse({ customerData: {}, amount: value }).success).toBe(false)
      }
      expect(publicSubmitSchema.parse({ customerData: {}, amount: '12.5' }).amount).toBe(12.5)
      expect(publicSubmitSchema.parse({ customerData: {}, amount: null }).amount).toBe(0)
      expect(publicSubmitSchema.parse({ customerData: {} }).amount).toBeUndefined()
    })
  })
})

describe('checkout session schemas', () => {
  const address = {
    addressLine1: ' Main St 1 ',
    city: 'Warsaw',
    postalCode: '00-001',
    country: 'pl',
  }

  it('accepts the cart and link sources on create and rejects unknown keys on both', () => {
    expect(checkoutSessionCreateSchema.parse({ source: 'cart' })).toEqual({ source: 'cart' })
    expect(checkoutSessionCreateSchema.parse({ source: 'link', slug: ' promo ' })).toEqual({ source: 'link', slug: 'promo' })
    expect(checkoutSessionCreateSchema.safeParse({ source: 'cart', cartId: 'cart-1' }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'cart', slug: 'promo' }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link', slug: 'promo', lines: [] }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link' }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link', slug: '  ' }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link', slug: 'x'.repeat(201) }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link', slug: 'x'.repeat(200) }).success).toBe(true)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'store' }).success).toBe(false)
  })

  it('accepts an empty cancel body only', () => {
    expect(checkoutSessionCancelSchema.parse({})).toEqual({})
    expect(checkoutSessionCancelSchema.safeParse({ reason: 'merchant' }).success).toBe(false)
  })

  it('parses a contact, address, consent and terms patch', () => {
    const parsed = checkoutSessionUpdateSchema.parse({
      email: ' buyer@example.com ',
      phone: '',
      shippingAddress: { ...address, name: ' Jan ', region: ' ' },
      billingAddress: null,
      billingSameAsShipping: true,
      locale: 'pl-PL',
      consentFlags: { marketing: true },
      termsAccepted: true,
    })

    expect(parsed).toEqual({
      email: 'buyer@example.com',
      phone: null,
      shippingAddress: { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL', name: 'Jan' },
      billingAddress: null,
      billingSameAsShipping: true,
      locale: 'pl-PL',
      consentFlags: { marketing: true },
      termsAccepted: true,
    })
    expect(checkoutSessionUpdateSchema.parse({})).toEqual({})
  })

  it('rejects unknown keys, lines, prices and malformed addresses', () => {
    expect(checkoutSessionUpdateSchema.safeParse({ status: 'completed' }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ lines: [] }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ shippingAddress: { ...address, street: 'x' } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ shippingAddress: { ...address, country: 'POL' } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ shippingAddress: { ...address, city: ' ' } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ consentFlags: { marketing: 'yes' } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ locale: null }).success).toBe(false)
  })
})

describe('checkout session request limits', () => {
  const address = { addressLine1: 'Main 1', city: 'Warsaw', postalCode: '00-001', country: 'pl' }

  it('trims and validates the e-mail, and clears it with null or a blank value', () => {
    expect(checkoutSessionUpdateSchema.parse({ email: '  buyer@example.com ' }).email).toBe('buyer@example.com')
    expect(checkoutSessionUpdateSchema.parse({ email: null }).email).toBeNull()
    expect(checkoutSessionUpdateSchema.parse({ email: '   ' }).email).toBeNull()
    const invalid = checkoutSessionUpdateSchema.safeParse({ email: 'not-an-email' })
    expect(invalid.success).toBe(false)
    expect(invalid.error?.issues[0]?.message).toBe('checkout.validation.common.invalidEmail')
    const tooLong = checkoutSessionUpdateSchema.safeParse({ email: `${'a'.repeat(250)}@example.com` })
    expect(tooLong.error?.issues[0]?.message).toBe('checkout.validation.common.tooLong')
  })

  it('caps the phone, the address texts, the postal code and the locale', () => {
    expect(checkoutSessionUpdateSchema.safeParse({ phone: '1'.repeat(32) }).success).toBe(true)
    expect(checkoutSessionUpdateSchema.safeParse({ phone: '1'.repeat(33) }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.parse({ shippingAddress: address }).shippingAddress?.country).toBe('PL')
    expect(checkoutSessionUpdateSchema.safeParse({ shippingAddress: { ...address, city: 'c'.repeat(256) } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ shippingAddress: { ...address, region: 'r'.repeat(256) } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ billingAddress: { ...address, postalCode: '1'.repeat(33) } }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ locale: 'x'.repeat(36) }).success).toBe(false)
    expect(checkoutSessionUpdateSchema.safeParse({ locale: 'en-GB' }).success).toBe(true)
  })

  it('accepts only a known step in a strict step body', () => {
    expect(checkoutSessionStepSchema.parse({ to: 'addresses' })).toEqual({ to: 'addresses' })
    expect(checkoutSessionStepSchema.safeParse({ to: 'submit' }).success).toBe(false)
    expect(checkoutSessionStepSchema.safeParse({ to: 'contact', force: true }).success).toBe(false)
  })

  it('accepts only a method code in the strict delivery and payment bodies, never a price or a window', () => {
    expect(checkoutSessionDeliverySelectSchema.parse({ deliveryMethodCode: ' flat_rate ' })).toEqual({ deliveryMethodCode: 'flat_rate' })
    expect(checkoutSessionDeliverySelectSchema.safeParse({ deliveryMethodCode: '' }).success).toBe(false)
    expect(checkoutSessionDeliverySelectSchema.safeParse({ deliveryMethodCode: 'x'.repeat(201) }).success).toBe(false)
    expect(checkoutSessionDeliverySelectSchema.safeParse({ deliveryMethodCode: 'flat_rate', cost: '0' }).success).toBe(false)
    expect(checkoutSessionDeliverySelectSchema.safeParse({ deliveryMethodCode: 'flat_rate', deliveryWindowId: '00000000-0000-4000-8000-000000000000' }).success).toBe(false)
    expect(checkoutSessionPaymentSelectSchema.parse({ paymentMethodCode: 'stripe' })).toEqual({ paymentMethodCode: 'stripe' })
    expect(checkoutSessionPaymentSelectSchema.safeParse({ paymentMethodCode: 'x'.repeat(101) }).success).toBe(false)
    expect(checkoutSessionPaymentSelectSchema.safeParse({ paymentMethodCode: 'stripe', purchaseOrderNumber: 'PO-1' }).success).toBe(false)
  })
})

describe('checkout link settings', () => {
  const SALES_CHANNEL_ID = '5c0b9a3e-6f0f-4a4f-9d1e-2d6f4b7c1a10'
  const payLinkBase = {
    name: 'QA link',
    pricingMode: 'fixed',
    fixedPriceAmount: 49.99,
    fixedPriceCurrencyCode: 'USD',
    gatewayProviderKey: 'mock',
  }

  test('createLinkSchema parses the link settings for cart-backed links', () => {
    const result = createLinkSchema.parse({
      ...payLinkBase,
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShipping: { amount: '9.90', currencyCode: 'usd' },
      flatRateShippingLabel: ' Courier ',
      flatRateShippingTaxRate: '23.00',
    })

    expect(result.salesChannelId).toBe(SALES_CHANNEL_ID)
    expect(result.flatRateShipping).toEqual({ amount: '9.9', currencyCode: 'USD' })
    expect(result.flatRateShippingLabel).toBe('Courier')
    expect(result.flatRateShippingTaxRate).toBe('23')
  })

  test('createLinkSchema normalizes blank and null link settings', () => {
    const result = createLinkSchema.parse({
      ...payLinkBase,
      salesChannelId: null,
      flatRateShipping: null,
      flatRateShippingLabel: '  ',
      flatRateShippingTaxRate: '',
    })

    expect(result.salesChannelId).toBeNull()
    expect(result.flatRateShipping).toBeNull()
    expect(result.flatRateShippingLabel).toBeNull()
    expect(result.flatRateShippingTaxRate).toBeNull()
  })

  test.each([
    ['salesChannelId', 'not-a-uuid'],
    ['flatRateShipping', { amount: '-1', currencyCode: 'USD' }],
    ['flatRateShipping', { amount: 9.9, currencyCode: 'USD' }],
    ['flatRateShipping', { amount: '9.90', currencyCode: 'US' }],
    ['flatRateShippingTaxRate', '-1'],
    ['flatRateShippingTaxRate', 'abc'],
  ])('createLinkSchema rejects %s = %p', (key, value) => {
    expect(createLinkSchema.safeParse({ ...payLinkBase, [key]: value }).success).toBe(false)
  })

  test('template create and update schemas carry the link settings', () => {
    const created = createTemplateSchema.parse({
      ...payLinkBase,
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShipping: { amount: '5', currencyCode: 'EUR' },
      flatRateShippingTaxRate: 8,
    })
    expect(created.salesChannelId).toBe(SALES_CHANNEL_ID)
    expect(created.flatRateShipping).toEqual({ amount: '5', currencyCode: 'EUR' })
    expect(created.flatRateShippingTaxRate).toBe('8')

    const updated = updateTemplateSchema.parse({ id: TEMPLATE_ID, flatRateShipping: null, flatRateShippingLabel: 'Pickup' })
    expect(updated.flatRateShipping).toBeNull()
    expect(updated.flatRateShippingLabel).toBe('Pickup')
    expect(Object.prototype.hasOwnProperty.call(updated, 'salesChannelId')).toBe(false)

    const linkUpdate = updateLinkSchema.parse({ id: TEMPLATE_ID, salesChannelId: SALES_CHANNEL_ID })
    expect(linkUpdate.salesChannelId).toBe(SALES_CHANNEL_ID)
    expect(Object.prototype.hasOwnProperty.call(linkUpdate, 'flatRateShipping')).toBe(false)
  })

  test('a simple checkout link skips pricing consistency and defaults pricingMode to fixed', () => {
    const link = createLinkSchema.parse(
      withSimpleCheckoutPricingDefault({ name: 'Cart link', checkoutType: 'simple_checkout', gatewayProviderKey: 'mock' }),
    )
    expect(link.pricingMode).toBe('fixed')
    expect(link.fixedPriceAmount).toBeUndefined()

    const template = createTemplateSchema.parse({
      name: 'Cart template',
      checkoutType: 'simple_checkout',
      pricingMode: 'custom_amount',
      gatewayProviderKey: 'mock',
    })
    expect(template.pricingMode).toBe('custom_amount')

    expect(updateLinkSchema.safeParse({ id: TEMPLATE_ID, checkoutType: 'simple_checkout', pricingMode: 'price_list' }).success).toBe(true)
    expect(createLinkSchema.safeParse(withSimpleCheckoutPricingDefault({ name: 'Cart link', checkoutType: 'simple_checkout' })).success).toBe(false)
    expect(withSimpleCheckoutPricingDefault({ checkoutType: 'pay_link' })).toEqual({ checkoutType: 'pay_link' })
  })

  test('a pay link keeps pricing consistency', () => {
    expect(createLinkSchema.safeParse({ name: 'Pay link', gatewayProviderKey: 'mock' }).success).toBe(false)
    expect(createLinkSchema.safeParse({ name: 'Pay link', pricingMode: 'fixed', gatewayProviderKey: 'mock' }).success).toBe(false)
    expect(createTemplateSchema.safeParse({ name: 'Pay template', checkoutType: 'pay_link', pricingMode: 'fixed', gatewayProviderKey: 'mock' }).success).toBe(false)
    expect(updateLinkSchema.safeParse({ id: TEMPLATE_ID, pricingMode: 'price_list' }).success).toBe(false)
  })
})

describe('checkout link cart template lines', () => {
  const PRODUCT_ID = '6f1d2c3b-4a5e-4f60-8b7a-9c8d7e6f5a41'
  const VARIANT_ID = '7a2e3d4c-5b6f-4071-9c8b-0d9e8f7a6b52'
  const line = {
    productId: PRODUCT_ID,
    name: ' Starter kit ',
    quantity: 2,
    currencyCode: 'pln',
  }

  test('parses a line with an optional gross override in the line currency', () => {
    const parsed = checkoutLinkCartTemplateLineSchema.parse({
      ...line,
      variantId: VARIANT_ID,
      sku: ' KIT-1 ',
      unitPriceOverride: { amount: '19.99', currencyCode: 'PLN' },
      isQuantityEditable: true,
      sortOrder: 3,
    })
    expect(parsed).toEqual({
      productId: PRODUCT_ID,
      variantId: VARIANT_ID,
      name: 'Starter kit',
      sku: 'KIT-1',
      quantity: 2,
      unitPriceOverride: { amount: '19.99', currencyCode: 'PLN' },
      currencyCode: 'PLN',
      isQuantityEditable: true,
      sortOrder: 3,
    })
    expect(checkoutLinkCartTemplateLineSchema.parse({ ...line, unitPriceOverride: null }).unitPriceOverride).toBeNull()
  })

  test('accepts only http and https image urls', () => {
    expect(checkoutLinkCartTemplateLineSchema.parse({ ...line, imageUrl: 'https://cdn.example/kit.png' }).imageUrl).toBe('https://cdn.example/kit.png')
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, imageUrl: 'javascript:alert(1)' }).success).toBe(false)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, imageUrl: 'data:image/png;base64,AAAA' }).success).toBe(false)
  })

  test('requires a catalog product on every line', () => {
    const { productId: _productId, ...withoutProduct } = line
    expect(checkoutLinkCartTemplateLineSchema.safeParse(withoutProduct).success).toBe(false)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, productId: null }).success).toBe(false)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, productId: 'sku-1' }).success).toBe(false)
  })

  test.each([0, -1, 1.5, 10001, null])('rejects quantity %p', (quantity) => {
    const result = checkoutLinkCartTemplateLineSchema.safeParse({ ...line, quantity })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.message).toBe('checkout.validation.cartTemplateLines.quantityRange')
  })

  test('accepts the quantity bounds', () => {
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, quantity: 1 }).success).toBe(true)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, quantity: 10000 }).success).toBe(true)
  })

  test('rejects a negative sort order, a blank name and a negative override', () => {
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, sortOrder: -1 }).success).toBe(false)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({ ...line, name: '  ' }).success).toBe(false)
    expect(checkoutLinkCartTemplateLineSchema.safeParse({
      ...line,
      unitPriceOverride: { amount: '-1', currencyCode: 'PLN' },
    }).success).toBe(false)
  })

  test('rejects an override in another currency than the line', () => {
    const result = checkoutLinkCartTemplateLineSchema.safeParse({
      ...line,
      unitPriceOverride: { amount: '10', currencyCode: 'EUR' },
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({ path: ['unitPriceOverride'], message: 'checkout.validation.cartTemplateLines.overrideCurrency' }),
      ])
    }
  })

  test('accepts an empty list and refuses more than one currency per link', () => {
    expect(checkoutLinkCartTemplateLinesSchema.parse([])).toEqual([])
    expect(checkoutLinkCartTemplateLinesSchema.safeParse([line, { ...line, currencyCode: 'PLN' }]).success).toBe(true)
    const result = checkoutLinkCartTemplateLinesSchema.safeParse([line, { ...line, currencyCode: 'EUR' }])
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({ path: [1, 'currencyCode'], message: 'checkout.validation.cartTemplateLines.singleCurrency' }),
      ])
    }
  })

  test('caps the list at 100 lines', () => {
    expect(checkoutLinkCartTemplateLinesSchema.safeParse(Array.from({ length: 100 }, () => line)).success).toBe(true)
    const result = checkoutLinkCartTemplateLinesSchema.safeParse(Array.from({ length: 101 }, () => line))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.message).toBe('checkout.validation.cartTemplateLines.tooMany')
  })

  test.each([
    ['10', '20'],
    ['20', '10'],
    ['10', null],
    [null, '10'],
  ])('rejects duplicate product/variant prices %p and %p at the conflicting row', (firstPrice, secondPrice) => {
    const override = (amount: string | null) => amount === null ? null : { amount, currencyCode: 'PLN' }
    const result = checkoutLinkCartTemplateLinesSchema.safeParse([
      { ...line, unitPriceOverride: override(firstPrice) },
      { ...line, unitPriceOverride: override(secondPrice) },
    ])

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({
          path: [1, 'unitPriceOverride'],
          message: 'checkout.validation.cartTemplateLines.conflictingPrices',
        }),
      ])
    }
  })

  test.each([
    ['10', '10.0'],
    [null, null],
  ])('allows duplicate product/variant rows with equivalent prices %p and %p', (firstPrice, secondPrice) => {
    const override = (amount: string | null) => amount === null ? null : { amount, currencyCode: 'PLN' }

    expect(checkoutLinkCartTemplateLinesSchema.safeParse([
      { ...line, unitPriceOverride: override(firstPrice) },
      { ...line, unitPriceOverride: override(secondPrice) },
    ]).success).toBe(true)
  })
})
