import { createHmac } from 'crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { clearPaymentGatewayDescriptors, registerPaymentGatewayDescriptor } from '@open-mercato/shared/modules/payment_gateways/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CheckoutLink, CheckoutLinkSlugOwner, CheckoutTransaction } from '../../data/entities'
import { createLinkSchema } from '../../data/validators'
import {
  deriveConfiguredCurrencies,
  applyTerminalTransactionState,
  buildConsentProof,
  ensureUniqueSlug,
  getCheckoutCustomerFieldSemanticType,
  isIdempotentCheckoutTransactionStatusConflict,
  parseCheckoutInput,
  pickExplicitParsedOverrides,
  resolveLoadedCheckoutCustomFields,
  resolveSubmittedAmount,
  serializeTemplateOrLink,
  serializeTransaction,
  signCheckoutAccessToken,
  toTemplateOrLinkMutationInput,
  validateCheckoutCustomerData,
  validateDescriptorCurrencies,
  verifyCheckoutAccessToken,
} from '../utils'

function createLink(overrides: Partial<CheckoutLink> = {}): CheckoutLink {
  const link = new CheckoutLink()
  link.id = 'link_1'
  link.organizationId = 'org_1'
  link.tenantId = 'tenant_1'
  link.name = 'Test link'
  link.slug = 'test-link'
  link.pricingMode = 'fixed'
  link.fixedPriceAmount = '99.99'
  link.fixedPriceCurrencyCode = 'USD'
  link.fixedPriceIncludesTax = true
  link.status = 'active'
  Object.assign(link, overrides)
  return link
}

describe('checkout utils', () => {
  const originalAuthSecret = process.env.AUTH_SECRET
  const originalNextAuthSecret = process.env.NEXTAUTH_SECRET
  const originalJwtSecret = process.env.JWT_SECRET
  const originalTenantEncryptionFallbackKey = process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY

  beforeEach(() => {
    clearPaymentGatewayDescriptors()
    process.env.AUTH_SECRET = 'checkout-test-secret'
    delete process.env.NEXTAUTH_SECRET
    delete process.env.JWT_SECRET
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  })

  afterAll(() => {
    if (originalAuthSecret == null) {
      delete process.env.AUTH_SECRET
    } else {
      process.env.AUTH_SECRET = originalAuthSecret
    }
    if (originalNextAuthSecret == null) {
      delete process.env.NEXTAUTH_SECRET
    } else {
      process.env.NEXTAUTH_SECRET = originalNextAuthSecret
    }
    if (originalJwtSecret == null) {
      delete process.env.JWT_SECRET
    } else {
      process.env.JWT_SECRET = originalJwtSecret
    }
    if (originalTenantEncryptionFallbackKey == null) {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    } else {
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = originalTenantEncryptionFallbackKey
    }
  })

  it('resolves fixed pricing from the server configuration', () => {
    const link = createLink()
    expect(resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: 99.99,
    })).toEqual({
      amount: 99.99,
      amountExact: '99.99',
      currencyCode: 'USD',
      selectedPriceItemId: null,
    })
  })

  it('ensures slug uniqueness globally even when another tenant already uses the requested slug', async () => {
    const find = jest.fn()
      .mockResolvedValueOnce([{ id: 'other-tenant-link', slug: 'shared-slug' }])
      .mockResolvedValueOnce([])

    await expect(ensureUniqueSlug(
      { find } as unknown as EntityManager,
      { tenantId: 'tenant_2', organizationId: 'org_2' },
      'shared-slug',
      'Shared slug',
    )).resolves.toBe('shared-slug-2')
    expect(find).toHaveBeenCalledTimes(2)
    expect(find).toHaveBeenNthCalledWith(1, CheckoutLink, {
      slug: { $in: expect.arrayContaining(['shared-slug', 'shared-slug-2']) },
      deletedAt: null,
    }, { fields: ['id', 'slug', 'tenantId', 'organizationId'] })
    expect(find).toHaveBeenNthCalledWith(2, CheckoutLinkSlugOwner, {
      slug: { $in: expect.not.arrayContaining(['shared-slug']) },
    }, { fields: ['slug', 'tenantId', 'organizationId'] })
  })

  it.each([
    ['the same organization', 'tenant_2', 'org_2', 'retired-slug'],
    ['another organization in the same tenant', 'tenant_2', 'org_1', 'retired-slug-2'],
    ['another tenant', 'tenant_1', 'org_1', 'retired-slug-2'],
    ['multiple historical scopes', null, null, 'retired-slug-2'],
  ])('allocates a retired slug previously used by %s', async (_description, tenantId, organizationId, expected) => {
    const find = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ slug: 'retired-slug', tenantId, organizationId }])

    await expect(ensureUniqueSlug(
      { find } as unknown as EntityManager,
      { tenantId: 'tenant_2', organizationId: 'org_2' },
      'retired-slug',
      'Pay link',
    )).resolves.toBe(expected)
  })

  it('keeps the slug of a live link when editing that link', async () => {
    const find = jest.fn()
      .mockResolvedValueOnce([{ id: 'editing-link', slug: 'current-slug', tenantId: 'tenant_2', organizationId: 'org_2' }])
      .mockResolvedValueOnce([])

    await expect(ensureUniqueSlug(
      { find } as unknown as EntityManager,
      { tenantId: 'tenant_2', organizationId: 'org_2' },
      'current-slug',
      'Pay link',
      'editing-link',
    )).resolves.toBe('current-slug')
  })

  it('requires the live link being edited to belong to the same organization', async () => {
    const find = jest.fn()
      .mockResolvedValueOnce([{ id: 'editing-link', slug: 'current-slug', tenantId: 'tenant_2', organizationId: 'org_1' }])
      .mockResolvedValueOnce([])

    await expect(ensureUniqueSlug(
      { find } as unknown as EntityManager,
      { tenantId: 'tenant_2', organizationId: 'org_2' },
      'current-slug',
      'Pay link',
      'editing-link',
    )).resolves.toBe('current-slug-2')
  })

  it('checks consecutive retired slugs in bounded batches and preserves suffix order', async () => {
    const retired = Array.from({ length: 36 }, (_, index) => ({
      slug: index === 0 ? 'retired-slug' : `retired-slug-${index + 1}`,
      tenantId: 'tenant_1',
      organizationId: 'org_1',
    }))
    const find = jest.fn(async (entity: unknown, where: { slug: { $in: string[] } }) => (
      entity === CheckoutLinkSlugOwner ? retired.filter(({ slug }) => where.slug.$in.includes(slug)) : []
    ))

    await expect(ensureUniqueSlug(
      { find } as unknown as EntityManager,
      { tenantId: 'tenant_2', organizationId: 'org_2' },
      'retired-slug',
      'Pay link',
    )).resolves.toBe('retired-slug-37')

    expect(find).toHaveBeenCalledTimes(4)
    expect(find.mock.calls.map(([entity, where]) => [entity, where.slug.$in.length, where.slug.$in[0]])).toEqual([
      [CheckoutLink, 32, 'retired-slug'],
      [CheckoutLinkSlugOwner, 32, 'retired-slug'],
      [CheckoutLink, 32, 'retired-slug-33'],
      [CheckoutLinkSlugOwner, 32, 'retired-slug-33'],
    ])
  })

  it('rejects fixed pricing when the submitted amount does not match', () => {
    const link = createLink()
    expect(() => resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: 120,
    })).toThrow(CrudHttpError)
  })

  it('resolves price-list pricing from the selected server-side item', () => {
    const link = createLink({
      pricingMode: 'price_list',
      fixedPriceAmount: null,
      fixedPriceCurrencyCode: null,
      priceListItems: [
        { id: 'vip', description: 'VIP', amount: 149.5, currencyCode: 'EUR' },
        { id: 'standard', description: 'Standard', amount: 99, currencyCode: 'EUR' },
      ],
    })

    expect(resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: 149.5,
      selectedPriceItemId: 'vip',
    })).toEqual({
      amount: 149.5,
      amountExact: '149.5',
      currencyCode: 'EUR',
      selectedPriceItemId: 'vip',
    })
  })

  it('compares submitted amounts exactly beyond float precision', () => {
    const link = createLink({ pricingMode: 'custom_amount', fixedPriceAmount: null, customAmountMin: '0.000000000000000001', customAmountMax: '1', customAmountCurrencyCode: 'ETH' })
    expect(resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: Number('0.000000000000000002'),
      amountExact: '0.000000000000000002',
    }).amountExact).toBe('0.000000000000000002')
    expect(() => resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: 0,
      amountExact: '0',
    })).toThrow()
  })

  it('checks custom amounts against the stored, currency-rounded bounds', () => {
    const link = createLink({ pricingMode: 'custom_amount', fixedPriceAmount: null, customAmountMin: '10', customAmountMax: '10.01', customAmountCurrencyCode: 'USD' })
    const submit = (amountExact: string) => resolveSubmittedAmount(link, {
      customerData: {},
      acceptedLegalConsents: {},
      amount: Number(amountExact),
      amountExact,
    })
    expect(submit('10').amountExact).toBe('10')
    expect(submit('10.01').amountExact).toBe('10.01')
    expect(() => submit('9.999')).toThrow(CrudHttpError)
    expect(() => submit('10.011')).toThrow(CrudHttpError)
  })

  it('stores consent proof only for accepted legal documents with markdown', () => {
    const link = createLink({
      legalDocuments: {
        terms: { title: 'Terms', markdown: 'terms body', required: true },
        privacyPolicy: { title: 'Privacy', markdown: 'privacy body', required: false },
      },
    })

    expect(buildConsentProof(link, { terms: true, privacyPolicy: false })).toMatchObject({
      terms: {
        title: 'Terms',
        required: true,
      },
    })
    expect(buildConsentProof(link, { terms: true, privacyPolicy: false })).not.toHaveProperty('privacyPolicy')
  })

  it('derives consent markdownHash from the server secret so it is tamper-evident', () => {
    const link = createLink({
      legalDocuments: {
        terms: { title: 'Terms', markdown: 'terms body', required: true },
      },
    })

    process.env.AUTH_SECRET = 'consent-secret-a'
    const proofWithSecretA = buildConsentProof(link, { terms: true, privacyPolicy: false }) as {
      terms: { markdownHash: string }
    }
    const hashWithSecretA = proofWithSecretA.terms.markdownHash

    const forgedHashFromPublicConstant = createHmac('sha256', 'terms').update('terms body').digest('hex')
    expect(hashWithSecretA).not.toBe(forgedHashFromPublicConstant)

    const forgedHashFromPlainSha = createHmac('sha256', 'terms').update('terms\nterms body').digest('hex')
    expect(hashWithSecretA).not.toBe(forgedHashFromPlainSha)

    process.env.AUTH_SECRET = 'consent-secret-b'
    const proofWithSecretB = buildConsentProof(link, { terms: true, privacyPolicy: false }) as {
      terms: { markdownHash: string }
    }
    expect(proofWithSecretB.terms.markdownHash).not.toBe(hashWithSecretA)
  })

  it('verifies password access tokens only for the matching slug', () => {
    const token = signCheckoutAccessToken('launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })

    expect(verifyCheckoutAccessToken(token, 'launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })).toBe(true)
    expect(verifyCheckoutAccessToken(token, 'other-link', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })).toBe(false)
    expect(verifyCheckoutAccessToken(token, 'launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:05:00.000Z',
    })).toBe(false)
  })

  it('falls back to JWT_SECRET for checkout password sessions', () => {
    delete process.env.AUTH_SECRET
    process.env.JWT_SECRET = 'checkout-jwt-secret'

    const token = signCheckoutAccessToken('launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })

    expect(verifyCheckoutAccessToken(token, 'launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })).toBe(true)
  })

  it('falls back to TENANT_DATA_ENCRYPTION_FALLBACK_KEY when auth secrets are unset', () => {
    delete process.env.AUTH_SECRET
    delete process.env.JWT_SECRET
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'checkout-encryption-fallback-secret'

    const token = signCheckoutAccessToken('launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })

    expect(verifyCheckoutAccessToken(token, 'launch-offer', {
      linkId: 'link_1',
      sessionVersion: '2026-03-20T10:00:00.000Z',
    })).toBe(true)
  })

  // #2675 — the checkout access cookie used to embed the link's bcrypt
  // passwordHash verbatim as `sessionVersion`. The payload segment is only
  // signed, not encrypted, so anyone with the cookie could base64url-decode
  // it and run an offline crack against the hash. The fix derives a
  // non-reversible HMAC of the input before embedding it.
  describe('access cookie payload does not expose the raw sessionVersion (#2675)', () => {
    const bcryptHash = '$2b$10$abcdefghijklmnopqrstuv1234567890ABCDEFGHIJKLMNOPQRSTUVwxyz12'
    const BCRYPT_PREFIX_RE = /^\$2[abxy]\$/

    function decodePayloadSegment(token: string): { sessionVersion?: string | null } {
      const [encoded] = token.split('.')
      const json = Buffer.from(encoded, 'base64url').toString('utf-8')
      return JSON.parse(json) as { sessionVersion?: string | null }
    }

    it('never embeds a bcrypt-shaped sessionVersion in the payload', () => {
      const token = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: bcryptHash,
      })

      const payload = decodePayloadSegment(token)
      expect(payload.sessionVersion).toBeTruthy()
      expect(payload.sessionVersion).not.toBe(bcryptHash)
      expect(payload.sessionVersion ?? '').not.toMatch(BCRYPT_PREFIX_RE)
    })

    it('verifies a cookie signed with the same passwordHash', () => {
      const token = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: bcryptHash,
      })

      expect(verifyCheckoutAccessToken(token, 'launch-offer', {
        linkId: 'link_1',
        sessionVersion: bcryptHash,
      })).toBe(true)
    })

    it('rotates the cookie when the passwordHash changes (old token rejected against new hash)', () => {
      const token = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: bcryptHash,
      })

      const rotatedHash = '$2b$10$ZZZZZZZZZZZZZZZZZZZZZuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuQ'
      expect(verifyCheckoutAccessToken(token, 'launch-offer', {
        linkId: 'link_1',
        sessionVersion: rotatedHash,
      })).toBe(false)
    })

    it('handles a null sessionVersion defensively without revealing input', () => {
      const token = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: null,
      })

      const payload = decodePayloadSegment(token)
      expect(payload.sessionVersion).toBeNull()
      // A caller that does not enforce a sessionVersion still accepts the cookie
      // (the signature + slug + linkId + exp are the floor of authenticity).
      expect(verifyCheckoutAccessToken(token, 'launch-offer', {
        linkId: 'link_1',
      })).toBe(true)
    })

    it('produces a different cookie payload for two different bcrypt hashes (rotation semantics intact)', () => {
      const tokenA = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: bcryptHash,
      })
      const tokenB = signCheckoutAccessToken('launch-offer', {
        linkId: 'link_1',
        sessionVersion: '$2b$10$differentdifferentdifferentdifferentdifferentdifferent',
      })

      const decodedA = decodePayloadSegment(tokenA).sessionVersion
      const decodedB = decodePayloadSegment(tokenB).sessionVersion
      expect(decodedA).toBeTruthy()
      expect(decodedB).toBeTruthy()
      expect(decodedA).not.toBe(decodedB)
    })
  })

  it('releases the link lock when a reserved transaction reaches a terminal status', () => {
    const link = createLink({
      activeReservationCount: 1,
      completionCount: 0,
      isLocked: true,
      maxCompletions: 1,
    })

    const completedResult = applyTerminalTransactionState(link, 'completed')
    expect(link.activeReservationCount).toBe(0)
    expect(link.completionCount).toBe(1)
    expect(link.isLocked).toBe(false)
    expect(completedResult.usageLimitReached).toBe(true)

    const failedLink = createLink({
      activeReservationCount: 1,
      completionCount: 0,
      isLocked: true,
      maxCompletions: 3,
    })
    const failedResult = applyTerminalTransactionState(failedLink, 'failed')
    expect(failedLink.activeReservationCount).toBe(0)
    expect(failedLink.completionCount).toBe(0)
    expect(failedLink.isLocked).toBe(false)
    expect(failedResult.usageLimitReached).toBe(false)
  })

  it('rejects currencies not supported by the selected gateway descriptor', () => {
    registerPaymentGatewayDescriptor({
      providerKey: 'stripe',
      label: 'Stripe',
      sessionConfig: {
        supportedCurrencies: ['USD', 'EUR'],
      },
    })

    expect(() => validateDescriptorCurrencies('stripe', ['PLN'])).toThrow(CrudHttpError)
    expect(() => validateDescriptorCurrencies('stripe', ['USD'])).not.toThrow()
  })

  it('ignores the hidden pricing currency of a simple checkout link but keeps its flat rate currency', () => {
    const flatRateShipping = { amount: '5', currencyCode: 'PLN' }
    expect(deriveConfiguredCurrencies({
      name: 'Cart link',
      checkoutType: 'simple_checkout',
      pricingMode: 'fixed',
      fixedPriceCurrencyCode: 'USD',
      flatRateShipping,
    } as Parameters<typeof deriveConfiguredCurrencies>[0])).toEqual(['PLN'])
    expect(deriveConfiguredCurrencies({
      name: 'Pay link',
      checkoutType: 'pay_link',
      pricingMode: 'fixed',
      fixedPriceCurrencyCode: 'USD',
      flatRateShipping,
    } as Parameters<typeof deriveConfiguredCurrencies>[0]).sort()).toEqual(['PLN', 'USD'])
  })

  it('keeps external logo url separate from attachment preview url when serializing', () => {
    const link = createLink({
      logoAttachmentId: '6e2ba1b0-3f1a-4104-a43a-123456789abc',
      logoUrl: 'https://cdn.example.com/logo.png',
    })

    expect(serializeTemplateOrLink(link)).toMatchObject({
      logoAttachmentId: '6e2ba1b0-3f1a-4104-a43a-123456789abc',
      logoUrl: 'https://cdn.example.com/logo.png',
      logoPreviewUrl:
        '/api/attachments/image/6e2ba1b0-3f1a-4104-a43a-123456789abc?width=640&height=240&cropType=contain',
    })
  })

  it('serializes link-only fields even when the record is a plain object', () => {
    const link = {
      ...createLink({
        templateId: 'template_1',
        completionCount: 1,
        activeReservationCount: 2,
        isLocked: true,
      }),
    } as CheckoutLink

    expect(serializeTemplateOrLink(link)).toMatchObject({
      slug: 'test-link',
      templateId: 'template_1',
      completionCount: 1,
      activeReservationCount: 2,
      isLocked: true,
    })
  })

  it('keeps template values when create-link input only provides explicit overrides', () => {
    expect(pickExplicitParsedOverrides(
      {
        templateId: 'template_1',
        name: 'Community Donation',
        title: 'Community donation',
      },
      {
        templateId: 'template_1',
        name: 'Community Donation',
        title: 'Community donation',
        collectCustomerDetails: true,
        customerFieldsSchema: [{ key: 'email', label: 'Email', kind: 'text', required: true, fixed: true, sortOrder: 0 }],
        displayCustomFieldsOnPage: false,
      },
    )).toEqual({
      templateId: 'template_1',
      name: 'Community Donation',
      title: 'Community donation',
    })
  })

  it('keeps the exact digits of a money field a template-based link overrides', () => {
    const template = createLink({
      fixedPriceAmount: '1.123456789012345678',
      fixedPriceOriginalAmount: '2.987654321098765432',
    })
    const rawInput = {
      templateId: '7a1f6c1e-2c55-4d8e-9a43-3d1f0b6a9c11',
      name: 'Precision link',
      pricingMode: 'fixed',
      fixedPriceAmount: '3.000000000000000007',
      fixedPriceCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
    }
    const { parsed } = parseCheckoutInput(rawInput, createLinkSchema.parse)
    const merged = toTemplateOrLinkMutationInput(template, pickExplicitParsedOverrides(rawInput, parsed))

    expect(merged.fixedPriceAmountExact).toBe('3.000000000000000007')
    expect(merged.fixedPriceOriginalAmountExact).toBe('2.987654321098765432')
  })

  it('rejects custom amount bounds whose exact min exceeds max beyond float precision', () => {
    const rawInput = {
      name: 'Precision range',
      pricingMode: 'custom_amount',
      customAmountMin: '1.000000000000000002',
      customAmountMax: '1.000000000000000001',
      customAmountCurrencyCode: 'USD',
      gatewayProviderKey: 'mock',
    }

    expect(() => parseCheckoutInput(rawInput, createLinkSchema.parse)).toThrow('checkout.validation.customAmount.range')
    expect(() => parseCheckoutInput(
      { ...rawInput, customAmountMin: '1.000000000000000001', customAmountMax: '1.000000000000000002' },
      createLinkSchema.parse,
    )).not.toThrow()
  })

  it('normalizes loaded checkout custom fields back to bare keys', () => {
    expect(resolveLoadedCheckoutCustomFields({
      cf_support_contact: 'team@example.com',
      cf_impact_summary: 'Supports workshops',
    })).toEqual({
      support_contact: 'team@example.com',
      impact_summary: 'Supports workshops',
    })
  })

  it('validates malformed email and phone customer data', () => {
    expect(getCheckoutCustomerFieldSemanticType({ key: 'email' })).toBe('email')
    expect(getCheckoutCustomerFieldSemanticType({ key: 'companyPhone' })).toBe('phone')

    expect(validateCheckoutCustomerData(
      [
        { key: 'email', kind: 'text', required: true },
        { key: 'phone', kind: 'text', required: false },
      ],
      {
        email: 'invalid-email',
        phone: 'wrong phone number',
      },
    )).toEqual({
      'customerData.email': 'checkout.payPage.validation.invalidEmail',
      'customerData.phone': 'checkout.payPage.validation.invalidPhone',
    })
  })

  it('hides user agent when the caller lacks PII access', () => {
    const transaction = new CheckoutTransaction()
    transaction.id = 'txn_1'
    transaction.linkId = 'link_1'
    transaction.amount = '99.99'
    transaction.currencyCode = 'USD'
    transaction.status = 'completed'
    transaction.idempotencyKey = 'idem_1'
    transaction.userAgent = 'Mozilla/5.0'

    expect(serializeTransaction(transaction, null, false).userAgent).toBeNull()
    expect(serializeTransaction(transaction, null, true).userAgent).toBe('Mozilla/5.0')
  })

  it('serializes decrypted JSONB strings back into object-shaped PII fields', () => {
    const transaction = new CheckoutTransaction()
    transaction.id = 'txn_1'
    transaction.linkId = 'link_1'
    transaction.amount = '99.99'
    transaction.currencyCode = 'USD'
    transaction.status = 'completed'
    transaction.idempotencyKey = 'idem_1'
    const decryptedTransaction = transaction as unknown as {
      acceptedLegalConsents: unknown
      customerData: unknown
    }
    decryptedTransaction.acceptedLegalConsents = '{"terms":{"title":"Terms of Service","required":true}}'
    decryptedTransaction.customerData = '{"email":"buyer@example.com"}'

    expect(serializeTransaction(transaction, null, true)).toMatchObject({
      acceptedLegalConsents: {
        terms: {
          title: 'Terms of Service',
          required: true,
        },
      },
      customerData: {
        email: 'buyer@example.com',
      },
    })
  })
})

describe('isIdempotentCheckoutTransactionStatusConflict', () => {
  it('accepts a 409 invalid_status_transition whose currentStatus is terminal', () => {
    const err = new CrudHttpError(409, { code: 'invalid_status_transition', currentStatus: 'failed' })
    expect(isIdempotentCheckoutTransactionStatusConflict(err)).toBe(true)
  })

  it('accepts a 409 concurrent_status_update whose currentStatus is terminal', () => {
    const err = new CrudHttpError(409, { code: 'concurrent_status_update', currentStatus: 'completed' })
    expect(isIdempotentCheckoutTransactionStatusConflict(err)).toBe(true)
  })

  it('rejects a 409 whose currentStatus is not terminal, because a retry can still apply it', () => {
    const err = new CrudHttpError(409, { code: 'concurrent_status_update', currentStatus: 'processing' })
    expect(isIdempotentCheckoutTransactionStatusConflict(err)).toBe(false)
  })

  it('rejects a 409 with an unrelated code', () => {
    const err = new CrudHttpError(409, { code: 'something_else', currentStatus: 'completed' })
    expect(isIdempotentCheckoutTransactionStatusConflict(err)).toBe(false)
  })

  it('rejects a 404', () => {
    const err = new CrudHttpError(404, { error: 'Transaction not found', code: 'checkout_transaction_not_found' })
    expect(isIdempotentCheckoutTransactionStatusConflict(err)).toBe(false)
  })

  it('rejects a generic Error', () => {
    expect(isIdempotentCheckoutTransactionStatusConflict(new Error('boom'))).toBe(false)
  })
})
