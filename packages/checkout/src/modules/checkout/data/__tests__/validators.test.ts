import { z } from 'zod'
import {
  assertExactCustomAmountRange,
  checkoutSessionCancelSchema,
  checkoutSessionCreateSchema,
  checkoutSessionDeliverySelectSchema,
  checkoutSessionPaymentSelectSchema,
  checkoutSessionStepSchema,
  checkoutSessionUpdateSchema,
  createLinkSchema,
  createTemplateSchema,
  priceListItemSchema,
  publicSubmitSchema,
  updateLinkSchema,
  updateTemplateSchema,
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

  it('accepts only the cart source on create and rejects unknown keys', () => {
    expect(checkoutSessionCreateSchema.parse({ source: 'cart' })).toEqual({ source: 'cart' })
    expect(checkoutSessionCreateSchema.safeParse({ source: 'link', slug: 'promo' }).success).toBe(false)
    expect(checkoutSessionCreateSchema.safeParse({ source: 'cart', cartId: 'cart-1' }).success).toBe(false)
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
