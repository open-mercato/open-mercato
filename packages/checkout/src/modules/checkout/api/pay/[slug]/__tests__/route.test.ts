import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { CheckoutLink } from '../../../../data/entities'
import polishCheckout from '../../../../i18n/pl.json'
import { resolveCheckoutPublicCustomFields } from '../../../../lib/customFields'
import { serializeTemplateOrLink, signCheckoutAccessToken } from '../../../../lib/utils'
import { readCheckoutAccessCookie, requirePreviewContext } from '../../../helpers'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('../../../../lib/customFields', () => ({
  resolveCheckoutPublicCustomFields: jest.fn(),
}))

jest.mock('../../../../lib/rateLimiter', () => ({
  enforceCheckoutRateLimit: jest.fn().mockResolvedValue(null),
}))

jest.mock('../../../helpers', () => ({
  ...jest.requireActual('../../../helpers'),
  readCheckoutAccessCookie: jest.fn(),
  requirePreviewContext: jest.fn(),
}))

function createLink(): CheckoutLink {
  return Object.assign(new CheckoutLink(), {
    id: '11111111-1111-4111-8111-111111111111',
    tenantId: 'tenant_1',
    organizationId: 'org_1',
    slug: 'donate',
    name: 'Donation',
    title: 'Support our work',
    status: 'active' as const,
    pricingMode: 'fixed' as const,
    fixedPriceAmount: '49.99',
    fixedPriceCurrencyCode: 'USD',
    fixedPriceIncludesTax: true,
    fixedPriceOriginalAmount: '69.99',
    customAmountMin: '10.00',
    customAmountMax: '100.00',
    customAmountCurrencyCode: 'EUR',
    priceListItems: [{ id: 'standard', description: 'Standard', amount: 49.99, currencyCode: 'USD' }],
    logoAttachmentId: '22222222-2222-4222-8222-222222222222',
    logoUrl: 'https://merchant.example/logo.png',
    gatewayProviderKey: 'mock',
    gatewaySettings: { privateSetting: 'admin-only-value' },
    customFieldsetCode: 'internal-fieldset',
    customerFieldsSchema: [{ key: 'email', label: 'Email', kind: 'email', required: true }],
    legalDocuments: { terms: { title: 'Terms', markdown: 'Terms body', required: true } },
    displayCustomFieldsOnPage: true,
    successTitle: 'Thank you',
    successMessage: 'Payment received',
    cancelTitle: 'Cancelled',
    cancelMessage: 'Payment cancelled',
    errorTitle: 'Try again',
    errorMessage: 'Payment failed',
    successEmailSubject: 'Private success subject',
    successEmailBody: 'Private success body',
    errorEmailSubject: 'Private error subject',
    errorEmailBody: 'Private error body',
    startEmailSubject: 'Private start subject',
    startEmailBody: 'Private start body',
    maxCompletions: 10,
    completionCount: 2,
    activeReservationCount: 1,
    templateId: 'template_1',
    isLocked: true,
    futureAdminField: 'must never be public',
  })
}

function expectedPublicResponse(link: CheckoutLink) {
  return {
    id: link.id,
    slug: 'donate',
    name: 'Donation',
    title: 'Support our work',
    subtitle: null,
    description: null,
    logoUrl: 'https://merchant.example/logo.png',
    logoPreviewUrl: '/api/checkout/pay/donate/logo',
    primaryColor: null,
    secondaryColor: null,
    backgroundColor: null,
    themeMode: 'auto',
    pricingMode: 'fixed',
    fixedPriceAmount: 49.99,
    fixedPriceAmountExact: '49.99',
    fixedPriceCurrencyCode: 'USD',
    fixedPriceIncludesTax: true,
    fixedPriceOriginalAmount: 69.99,
    fixedPriceOriginalAmountExact: '69.99',
    customAmountMin: 10,
    customAmountMinExact: '10',
    customAmountMax: 100,
    customAmountMaxExact: '100',
    customAmountCurrencyCode: 'EUR',
    priceListItems: link.priceListItems,
    gatewayProviderKey: 'mock',
    collectCustomerDetails: true,
    customerFieldsSchema: link.customerFieldsSchema,
    legalDocuments: link.legalDocuments,
    displayCustomFieldsOnPage: true,
    successTitle: 'Thank you',
    successMessage: 'Payment received',
    cancelTitle: 'Cancelled',
    cancelMessage: 'Payment cancelled',
    errorTitle: 'Try again',
    errorMessage: 'Payment failed',
    status: link.status,
    checkoutType: 'pay_link',
    publicCustomFields: [{ key: 'campaign', label: 'Campaign', value: 'Community', kind: 'text', multi: false }],
    legalEntity: null,
    available: true,
    remainingUses: 7,
    requiresPassword: false,
    preview: false,
  }
}

function readPayPage(query = '') {
  return GET(new Request(`https://merchant.example/api/checkout/pay/donate${query}`), {
    params: Promise.resolve({ slug: 'donate' }),
  })
}

describe('GET /api/checkout/pay/[slug] public response', () => {
  const originalAuthSecret = process.env.AUTH_SECRET
  let link: ReturnType<typeof createLink>

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.AUTH_SECRET = 'checkout-public-response-test-secret'
    link = createLink()
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: () => ({}),
    } as Awaited<ReturnType<typeof createRequestContainer>>)
    jest.mocked(findOneWithDecryption).mockResolvedValue(link)
    jest.mocked(loadCustomFieldValues).mockResolvedValue({ [link.id]: {} })
    jest.mocked(resolveCheckoutPublicCustomFields).mockResolvedValue([
      { key: 'campaign', label: 'Campaign', value: 'Community', kind: 'text', multi: false },
    ])
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'en',
      dict: {},
      t: createTranslator({}),
      translate: createFallbackTranslator({}),
    })
    jest.mocked(readCheckoutAccessCookie).mockReturnValue(null)
    jest.mocked(requirePreviewContext).mockResolvedValue({
      auth: { sub: 'viewer', tenantId: link.tenantId, orgId: link.organizationId },
      container: { resolve: () => ({}) },
    } as Awaited<ReturnType<typeof requirePreviewContext>>)
  })

  afterAll(() => {
    if (originalAuthSecret === undefined) delete process.env.AUTH_SECRET
    else process.env.AUTH_SECRET = originalAuthSecret
  })

  it.each([
    { locale: 'pl', dict: polishCheckout, expected: 'Nie znaleziono linku płatności' },
    { locale: 'en', dict: {}, expected: 'Payment link not found' },
  ] as const)('returns a readable $locale error for a missing payment link', async ({ locale, dict, expected }) => {
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null)
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale,
      dict,
      t: createTranslator(dict),
      translate: createFallbackTranslator(dict),
    })

    const response = await readPayPage()

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: expected })
  })

  it.each([
    { label: 'a public request', query: '' },
    { label: 'an authorized preview', query: '?preview=true' },
  ])('answers the not-found 404 for a simple checkout link on $label', async ({ query }) => {
    link.checkoutType = 'simple_checkout'
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale: 'en',
      dict: {},
      t: createTranslator({}),
      translate: createFallbackTranslator({}),
    })

    const response = await readPayPage(query)

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Payment link not found' })
    expect(loadCustomFieldValues).not.toHaveBeenCalled()
  })
  it.each(['\0', 'bad\0slug', 'invalid slug', 'a'.repeat(256)])(
    'returns 404 without querying the database for malformed slug %j (#13973)',
    async (slug) => {
      jest.mocked(resolveTranslations).mockResolvedValueOnce({
        locale: 'en',
        dict: {},
        t: createTranslator({}),
        translate: createFallbackTranslator({}),
      })

      const response = await GET(new Request('https://merchant.example/api/checkout/pay/%00'), {
        params: Promise.resolve({ slug }),
      })

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Payment link not found' })
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    },
  )

  it.each([
    { locale: 'pl', dict: polishCheckout, expected: 'Zbyt wiele żądań dotyczących strony płatności. Spróbuj ponownie później.' },
    { locale: 'en', dict: {}, expected: 'Too many checkout page requests. Please try again later.' },
  ] as const)('localizes 429 rate-limit responses in $locale', async ({ locale, dict, expected }) => {
    const { enforceCheckoutRateLimit } = jest.requireMock('../../../../lib/rateLimiter') as {
      enforceCheckoutRateLimit: jest.Mock
    }
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale,
      dict,
      t: createTranslator(dict),
      translate: createFallbackTranslator(dict),
    })
    enforceCheckoutRateLimit.mockImplementationOnce(async ({ errorMessage }: { errorMessage: string }) =>
      new Response(JSON.stringify({ error: errorMessage }), { status: 429 }),
    )

    const response = await readPayPage()

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: expected })
  })

  it('returns only the public allowlist for an unauthenticated payer', async () => {
    const response = await readPayPage()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(expectedPublicResponse(link))
  })

  it('includes additive legalEntity name when configured for the link tenant', async () => {
    const resolveLegalEntity = jest.fn(async () => ({
      identity: { name: 'Merchant GmbH' },
      source: 'tenant',
    }))
    jest.mocked(createRequestContainer).mockResolvedValueOnce({
      hasRegistration: (key: string) => key === 'legalEntityService' || key === 'em',
      resolve: (key: string) => (key === 'legalEntityService' ? { resolve: resolveLegalEntity } : {}),
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)

    const response = await readPayPage()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ...expectedPublicResponse(link),
      legalEntity: { name: 'Merchant GmbH' },
    })
    expect(resolveLegalEntity).toHaveBeenCalledWith({ scope: { tenantId: link.tenantId } })
  })

  it('keeps the password challenge minimal and does not load custom fields', async () => {
    link.passwordHash = 'password-session-version'

    const response = await readPayPage()

    expect(await response.json()).toEqual({ requiresPassword: true, title: 'Support our work' })
    expect(loadCustomFieldValues).not.toHaveBeenCalled()
    expect(resolveCheckoutPublicCustomFields).not.toHaveBeenCalled()
  })

  it('returns the same public allowlist after password verification', async () => {
    link.passwordHash = 'password-session-version'
    jest.mocked(readCheckoutAccessCookie).mockReturnValue(signCheckoutAccessToken(link.slug, {
      linkId: link.id,
      sessionVersion: link.passwordHash,
    }))

    const response = await readPayPage()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(expectedPublicResponse(link))
  })

  it('does not accept a password session for a different slug', async () => {
    link.passwordHash = 'password-session-version'
    jest.mocked(readCheckoutAccessCookie).mockReturnValue(signCheckoutAccessToken('other-link', {
      linkId: link.id,
      sessionVersion: link.passwordHash,
    }))

    const response = await readPayPage()

    expect(await response.json()).toEqual({ requiresPassword: true, title: 'Support our work' })
  })

  it('uses the public allowlist for authorized draft previews with payments disabled', async () => {
    link.status = 'draft'
    link.passwordHash = 'password-session-version'

    const response = await readPayPage('?preview=true')

    expect(requirePreviewContext).toHaveBeenCalled()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ...expectedPublicResponse(link),
      logoPreviewUrl: '/api/checkout/pay/donate/logo?preview=true',
      available: false,
      preview: true,
    })
  })

  it('falls back to the external logo URL when no logo attachment is set', async () => {
    link.logoAttachmentId = null
    link.logoUrl = 'https://merchant.example/logo.png'

    const response = await readPayPage()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      logoPreviewUrl: 'https://merchant.example/logo.png',
    })
  })

  it('still requires admin authorization for previews', async () => {
    jest.mocked(requirePreviewContext).mockRejectedValue(new CrudHttpError(401, { error: 'Unauthorized' }))

    const response = await readPayPage('?preview=true')

    expect(response.status).toBe(401)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('preserves unlimited availability without exposing raw usage counters', async () => {
    link.maxCompletions = null

    const response = await readPayPage()

    expect(await response.json()).toEqual({ ...expectedPublicResponse(link), remainingUses: null })
  })

  it('keeps email and management fields in the administrative serializer', () => {
    expect(serializeTemplateOrLink(link)).toMatchObject({
      successEmailSubject: link.successEmailSubject,
      successEmailBody: link.successEmailBody,
      errorEmailSubject: link.errorEmailSubject,
      errorEmailBody: link.errorEmailBody,
      startEmailSubject: link.startEmailSubject,
      startEmailBody: link.startEmailBody,
      sendSuccessEmail: true,
      sendErrorEmail: true,
      sendStartEmail: true,
      gatewaySettings: link.gatewaySettings,
      logoAttachmentId: link.logoAttachmentId,
      customFieldsetCode: link.customFieldsetCode,
      templateId: link.templateId,
      maxCompletions: 10,
      completionCount: 2,
      activeReservationCount: 1,
      isLocked: true,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    })
  })
})
