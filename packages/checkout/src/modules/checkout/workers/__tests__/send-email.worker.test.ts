import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'

const sendEmail = jest.fn()
const findOneWithDecryption = jest.fn()
const resolveNotificationDeliveryConfig = jest.fn()
const consume = jest.fn()

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/deliveryConfig', () => ({
  DEFAULT_NOTIFICATION_DELIVERY_CONFIG: {
    panelPath: '/backend/notifications',
    strategies: {
      database: { enabled: true },
      email: { enabled: true },
      custom: {},
    },
  },
  resolveNotificationDeliveryConfig: (...args: unknown[]) => resolveNotificationDeliveryConfig(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    t: (translationKey: string, fallbackOrVars?: string | Record<string, string>, vars?: Record<string, string>) => {
      const fallback = typeof fallbackOrVars === 'string'
        ? fallbackOrVars
        : translationKey.endsWith('.greeting') ? 'Hello {firstName}, {linkTitle}' : translationKey
      const variables = typeof fallbackOrVars === 'object' ? fallbackOrVars : vars
      return fallback.replace(/\{(\w+)\}/g, (match, key: string) => variables?.[key] ?? match)
    },
  }),
}))

jest.mock('../../emails/PaymentStartEmail', () => ({
  __esModule: true,
  default: jest.fn((props: unknown) => props),
}))

jest.mock('../../emails/PaymentSuccessEmail', () => ({
  __esModule: true,
  default: jest.fn((props: unknown) => props),
}))

jest.mock('../../emails/PaymentErrorEmail', () => ({
  __esModule: true,
  default: jest.fn((props: unknown) => props),
}))

const ISOLATED_ENV_KEYS = [
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS',
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION',
  'RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_POINTS',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_DURATION',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_BLOCK_DURATION',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_POINTS',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_DURATION',
  'RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_BLOCK_DURATION',
  'RATE_LIMIT_ENABLED',
  'RATE_LIMIT_STRATEGY',
  'OM_RATE_LIMIT_PROVIDER',
  'OM_INTEGRATION_TEST',
] as const

describe('checkout send-email worker', () => {
  const savedEnv = new Map<string, string | undefined>()

  beforeEach(() => {
    jest.clearAllMocks()
    savedEnv.clear()
    for (const key of ISOLATED_ENV_KEYS) {
      savedEnv.set(key, process.env[key])
      delete process.env[key]
    }
    consume.mockResolvedValue({ allowed: true })
    resolveNotificationDeliveryConfig.mockResolvedValue({
      panelPath: '/backend/notifications',
      strategies: {
        database: { enabled: true },
        email: {
          enabled: true,
          from: 'notifications@example.com',
          replyTo: 'reply@example.com',
        },
        custom: {},
      },
    })
  })

  afterEach(() => {
    for (const key of ISOLATED_ENV_KEYS) {
      const previous = savedEnv.get(key)
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  async function runEmail(type: 'start' | 'success' | 'error', options: {
    firstName?: string
    body?: string | null
    errorMessage?: string
  } = {}) {
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-1', linkId: 'link-1', email: 'buyer@example.com',
        firstName: options.firstName ?? 'Buyer', amount: '33.00', currencyCode: 'USD',
      })
      .mockResolvedValueOnce({
        id: 'link-1', title: 'Shop',
        [`${type}EmailBody`]: options.body,
        [`${type}EmailSubject`]: 'Payment for {{firstName}}',
      })
    const { default: handle } = await import('../send-email.worker')
    await handle({ payload: {
      type, transactionId: 'txn-1', tenantId: 'tenant-1', organizationId: 'org-1',
      ...(type === 'error' ? { errorMessage: options.errorMessage } : {}),
    } } as never, { resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({}) }
      if (name === 'rateLimiterService') return { consume }
      throw new Error(`[internal] Missing dependency: ${name}`)
    } } as never)
  }

  it.each(['start', 'success', 'error'] as const)('renders %s variables as literal text inside trusted Markdown', async (type) => {
    await runEmail(type, {
      firstName: 'Eve\r\n# Heading\n[Visit](https://fixture.example) **bold** <em>Sample</em>',
      body: '# Merchant\n\nHello **{{firstName}}**\n\n[Receipt](https://merchant.example)',
    })
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Payment for Eve # Heading [Visit](https://fixture.example) **bold** <em>Sample</em>',
      react: expect.objectContaining({
        bodyHtml: '<h1>Merchant</h1><p>Hello <strong>Eve # Heading [Visit](https://fixture.example) **bold** &lt;em&gt;Sample&lt;/em&gt;</strong></p><p><a href="https://merchant.example">Receipt</a></p>',
      }),
    }))
    const templatePaths = {
      start: '../../emails/PaymentStartEmail',
      success: '../../emails/PaymentSuccessEmail',
      error: '../../emails/PaymentErrorEmail',
    }
    const { default: Template } = jest.requireActual<{ default: (props: Record<string, unknown>) => ReactElement }>(templatePaths[type])
    const html = renderToStaticMarkup(Template(sendEmail.mock.calls[0][0].react))
    expect(html).not.toContain('href="https://fixture.example"')
    expect(html).not.toContain('<em>Sample</em>')
    expect(html).not.toContain('<h1>Heading')
    expect(html).toContain('href="https://merchant.example"')
  })

  it.each(['start', 'success', 'error'] as const)('collapses line breaks in the default %s greeting', async (type) => {
    await runEmail(type, { firstName: 'Eve\r\n# Heading\u2028More', body: null })
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      react: expect.objectContaining({
        firstName: 'Eve # Heading More', bodyHtml: null,
        copy: expect.objectContaining({ greeting: 'Hello Eve # Heading More, Shop' }),
      }),
    }))
  })

  it('escapes error variables and never expands variables inside HTML attributes or recursively', async () => {
    await runEmail('error', {
      firstName: '{{amount}}', errorMessage: '\n[Visit](https://fixture.example) "<&',
      body: '{{firstName}} {{errorMessage}} [View](https://merchant.example/{{firstName}})',
    })
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      react: expect.objectContaining({ bodyHtml: '<p>{{amount}} [Visit](https://fixture.example) &quot;&lt;&amp; <a href="https://merchant.example/{{firstName}}">View</a></p>' }),
    }))
  })

  it('keeps variables inside quoted link attributes and unknown variables literal', async () => {
    await runEmail('start', {
      body: '{{firstName}} {{toString}} [Details](https://merchant.example/`details`/{{firstName}})',
    })
    const bodyHtml = sendEmail.mock.calls[0][0].react.bodyHtml
    expect(bodyHtml).toContain('Buyer {{toString}}')
    expect(bodyHtml).toContain('/{{firstName}}">Details</a>')
  })

  it('suppresses start emails when their send budget is exhausted', async () => {
    consume.mockResolvedValueOnce({ allowed: false })
    await runEmail('start')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('does not send when the start email budget cannot be checked', async () => {
    consume.mockResolvedValueOnce({ allowed: true, degraded: true })
    await expect(runEmail('start')).rejects.toThrow('budget is unavailable')
    expect(sendEmail).not.toHaveBeenCalled()
  })

<<<<<<< HEAD
  it('keeps success and error receipts outside the pre-payment send budget', async () => {
    consume.mockResolvedValue({ allowed: false })
    await runEmail('success')
    await runEmail('error')
    expect(consume).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(2)
=======
  it('keeps success receipts outside the send budgets while falling back to built-in copy when custom-text budget is exhausted', async () => {
    consume.mockResolvedValue({ allowed: false })
    await runEmail('success', { firstName: 'Attacker https://phish.example', body: 'Custom receipt body [Promo](https://promo.example)' })
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume.mock.calls[0][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-custom-email-text' }))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [emailArgs] = sendEmail.mock.calls[0]
    expect(emailArgs.subject).not.toContain('Payment for')
    expect(emailArgs.subject).not.toContain('Shop')
    expect(emailArgs.react.bodyHtml).toBeNull()
    expect(emailArgs.react.firstName).toBe('checkout.systemEmails.common.customerFallback')
    expect(emailArgs.react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')
    expect(emailArgs.react.copy.greeting).not.toContain('phish.example')
  })

  it('suppresses error emails when their dedicated budget is exhausted without consuming custom-text budget', async () => {
    consume.mockResolvedValueOnce({ allowed: false })
    await runEmail('error', { firstName: 'Attacker https://phish.example', body: 'Custom error body [Promo](https://promo.example)' })
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledWith(
      expect.stringMatching(/^tenant-1:org-1:[a-f0-9]{64}$/),
      expect.objectContaining({ keyPrefix: 'checkout-error-email-recipient' }),
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('falls back to built-in copy on error emails when the dedicated error budget allows sending but custom-text budget is exhausted', async () => {
    consume
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false })
    await runEmail('error', { firstName: 'Attacker https://phish.example', body: 'Custom error body [Promo](https://promo.example)' })
    expect(consume).toHaveBeenCalledTimes(3)
    expect(consume.mock.calls[0][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-error-email-recipient' }))
    expect(consume.mock.calls[1][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-error-email-link' }))
    expect(consume.mock.calls[2][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-custom-email-text' }))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [emailArgs] = sendEmail.mock.calls[0]
    expect(emailArgs.subject).not.toContain('Payment for')
    expect(emailArgs.subject).not.toContain('Shop')
    expect(emailArgs.react.bodyHtml).toBeNull()
    expect(emailArgs.react.firstName).toBe('checkout.systemEmails.common.customerFallback')
    expect(emailArgs.react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')
    expect(emailArgs.react.copy.greeting).not.toContain('phish.example')
  })

  it('still delivers success and error receipts with built-in copy when the limiter is degraded or throws', async () => {
    consume.mockResolvedValueOnce({ allowed: true, degraded: true })
    await runEmail('success', { firstName: 'Attacker Name', body: 'Custom body' })

    consume
      .mockResolvedValueOnce({ allowed: true, degraded: true })
      .mockResolvedValueOnce({ allowed: true, degraded: true })
    await runEmail('error', { firstName: 'Attacker Name', body: 'Custom error body' })

    consume
      .mockRejectedValueOnce(new Error('redis down'))
      .mockRejectedValueOnce(new Error('redis offline'))
    await runEmail('error', { firstName: 'Attacker Name', body: 'Custom error body' })

    expect(sendEmail).toHaveBeenCalledTimes(3)
    for (const [emailArgs] of sendEmail.mock.calls) {
      expect(emailArgs.subject).not.toContain('Payment for')
      expect(emailArgs.subject).not.toContain('Shop')
      expect(emailArgs.react.bodyHtml).toBeNull()
      expect(emailArgs.react.firstName).toBe('checkout.systemEmails.common.customerFallback')
      expect(emailArgs.react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')
    }
  })

  it('does not consume custom-text budget when sending is disabled, start or error is suppressed, or no custom text is present', async () => {
    consume.mockResolvedValueOnce({ allowed: false })
    await runEmail('start', { body: 'Custom start body' })
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume.mock.calls[0][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-start-email-recipient' }))
    expect(sendEmail).not.toHaveBeenCalled()

    consume.mockClear()
    consume.mockResolvedValueOnce({ allowed: false })
    await runEmail('error', { body: 'Custom error body' })
    expect(consume).toHaveBeenCalledTimes(1)
    expect(consume.mock.calls[0][1]).toEqual(expect.objectContaining({ keyPrefix: 'checkout-error-email-recipient' }))
    expect(sendEmail).not.toHaveBeenCalled()

    const { default: handle } = await import('../send-email.worker')
    const resolveCtx = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => ({}) }
        if (name === 'rateLimiterService') return { consume }
        throw new Error(`Missing dependency: ${name}`)
      },
    } as never

    for (const [type, flag] of [
      ['start', 'sendStartEmail'],
      ['success', 'sendSuccessEmail'],
      ['error', 'sendErrorEmail'],
    ] as const) {
      consume.mockClear()
      sendEmail.mockClear()
      findOneWithDecryption
        .mockResolvedValueOnce({
          id: `txn-disabled-${type}`, linkId: 'link-disabled', email: 'buyer@example.com',
          firstName: 'Buyer', amount: '10.00', currencyCode: 'USD',
        })
        .mockResolvedValueOnce({
          id: 'link-disabled', title: 'Disabled Link', name: 'Disabled Link',
          [flag]: false,
          [`${type}EmailSubject`]: 'Should not send',
        })
      await handle(
        { payload: { type, transactionId: `txn-disabled-${type}`, tenantId: 'tenant-1', organizationId: 'org-1' } } as never,
        resolveCtx,
      )
      expect(consume).not.toHaveBeenCalled()
      expect(sendEmail).not.toHaveBeenCalled()
    }

    consume.mockClear()
    sendEmail.mockClear()
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-nolink', linkId: 'link-deleted', email: 'buyer@example.com',
        firstName: '   ', amount: '10.00', currencyCode: 'USD',
      })
      .mockResolvedValueOnce(null)
    await handle(
      { payload: { type: 'success', transactionId: 'txn-nolink', tenantId: 'tenant-1', organizationId: 'org-1' } } as never,
      resolveCtx,
    )
    expect(consume).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].react.bodyHtml).toBeNull()
    expect(sendEmail.mock.calls[0][0].react.firstName).toBe('checkout.systemEmails.common.customerFallback')
    expect(sendEmail.mock.calls[0][0].react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')
  })

  it('falls back to link.name when link.title is empty or whitespace and strips link.name when over budget', async () => {
    const { default: handle } = await import('../send-email.worker')
    const resolveCtx = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => ({}) }
        if (name === 'rateLimiterService') return { consume }
        throw new Error(`Missing dependency: ${name}`)
      },
    } as never

    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-name-allowed', linkId: 'link-name', email: 'buyer@example.com',
        firstName: '   ', amount: '10.00', currencyCode: 'USD',
      })
      .mockResolvedValueOnce({
        id: 'link-name', title: '   ', name: 'Merchant Fallback Name',
        successEmailSubject: null, successEmailBody: null, sendSuccessEmail: true,
      })
    await handle(
      { payload: { type: 'success', transactionId: 'txn-name-allowed', tenantId: 'tenant-1', organizationId: 'org-1' } } as never,
      resolveCtx,
    )
    expect(sendEmail.mock.calls[0][0].subject).toContain('Merchant Fallback Name')
    expect(sendEmail.mock.calls[0][0].react.linkTitle).toBe('Merchant Fallback Name')
    expect(sendEmail.mock.calls[0][0].react.firstName).toBe('checkout.systemEmails.common.customerFallback')

    consume.mockResolvedValueOnce({ allowed: false })
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-name-blocked', linkId: 'link-name', email: 'buyer@example.com',
        firstName: 'Attacker https://evil.test', amount: '10.00', currencyCode: 'USD',
      })
      .mockResolvedValueOnce({
        id: 'link-name', title: null, name: 'Merchant Fallback Name',
        successEmailSubject: null, successEmailBody: null, sendSuccessEmail: true,
      })
    await handle(
      { payload: { type: 'success', transactionId: 'txn-name-blocked', tenantId: 'tenant-1', organizationId: 'org-1' } } as never,
      resolveCtx,
    )
    const blockedCall = sendEmail.mock.calls[1][0]
    expect(JSON.stringify(blockedCall)).not.toContain('Merchant Fallback Name')
    expect(JSON.stringify(blockedCall)).not.toContain('evil.test')
    expect(blockedCall.react.firstName).toBe('checkout.systemEmails.common.customerFallback')
    expect(blockedCall.react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')
>>>>>>> 8daf128d01 (fix(checkout): enforce daily tenant custom-text budget on pay-link emails (#14635) (#14702))
  })

  it.each(['start', 'success', 'error'] as const)('uses tenant notification sender settings for %s emails', async (type) => {
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-1',
        tenantId: 'tenant-1',
        linkId: 'link-1',
        email: 'buyer@example.com',
        firstName: 'Piotr',
        amount: '33.00',
        currencyCode: 'USD',
      })
      .mockResolvedValueOnce({
        id: 'link-1',
        title: 'Spring Gala 2026',
        name: 'Spring Gala 2026',
        successEmailSubject: 'Your Spring Gala ticket is confirmed',
        successEmailBody: null,
        sendSuccessEmail: true,
      })

    const { default: handle } = await import('../send-email.worker')

    await handle(
      {
        payload: {
          type,
          transactionId: 'txn-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => ({}) }
          if (name === 'rateLimiterService') return { consume }
          throw new Error(`Missing dependency: ${name}`)
        },
      } as never,
    )

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
    )
    expect(resolveNotificationDeliveryConfig).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ tenantId: 'tenant-1' }),
    )
    const expectedSubjects = {
      start: 'Payment initiated - Spring Gala 2026',
      success: 'Your Spring Gala ticket is confirmed',
      error: 'Payment failed - Spring Gala 2026',
    }
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'buyer@example.com',
        from: 'notifications@example.com',
        replyTo: 'reply@example.com',
        subject: expectedSubjects[type],
      }),
    )
  })
<<<<<<< HEAD
=======

  it('shows the amount with the currency decimals', async () => {
    findOneWithDecryption
      .mockResolvedValueOnce({
        id: 'txn-2',
        linkId: 'link-2',
        email: 'buyer@example.com',
        firstName: 'Piotr',
        amount: '12.5',
        currencyCode: 'USD',
      })
      .mockResolvedValueOnce({
        id: 'link-2',
        title: 'Spring Gala 2026',
        name: 'Spring Gala 2026',
        successEmailSubject: null,
        successEmailBody: null,
        sendSuccessEmail: true,
      })

    const { default: handle } = await import('../send-email.worker')

    await handle(
      {
        payload: {
          type: 'success',
          transactionId: 'txn-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      } as never,
      {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => ({}) }
          throw new Error(`Missing dependency: ${name}`)
        },
      } as never,
    )

    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ react: expect.objectContaining({ amount: '12.50', currencyCode: 'USD' }) }),
    )
  })

  it('strips tenant subject, body, and link title after the daily custom-text budget is exhausted while still sending receipts and isolating other tenants', async () => {
    const rateLimiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'checkout-custom-text-test',
      trustProxyDepth: 0,
    })
    const { default: handle } = await import('../send-email.worker')
    const types: Array<'start' | 'success' | 'error'> = ['start', 'success', 'error']

    async function runWithRealLimiter(input: {
      index: number
      type: 'start' | 'success' | 'error'
      tenantId: string
      organizationId: string
      linkId: string
    }) {
      findOneWithDecryption
        .mockResolvedValueOnce({
          id: `txn-${input.tenantId}-${input.index}`,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          linkId: input.linkId,
          email: `buyer-${input.index}@example.com`,
          firstName: `AttackerFirstName ${input.index} https://evil.test`,
          amount: '49.00',
          currencyCode: 'USD',
        })
        .mockResolvedValueOnce({
          id: input.linkId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          title: `Tenant Promo Link ${input.index}`,
          name: `Tenant Internal Name ${input.index}`,
          [`${input.type}EmailSubject`]: `Promo Subject ${input.index}`,
          [`${input.type}EmailBody`]: `Visit [Promo Site ${input.index}](https://promo.example/${input.index})`,
          sendStartEmail: true,
          sendSuccessEmail: true,
          sendErrorEmail: true,
        })

      await handle(
        {
          payload: {
            type: input.type,
            transactionId: `txn-${input.tenantId}-${input.index}`,
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            ...(input.type === 'error' ? { errorMessage: 'Card declined' } : {}),
          },
        } as never,
        {
          resolve: (name: string) => {
            if (name === 'em') return { fork: () => ({}) }
            if (name === 'rateLimiterService') return rateLimiter
            throw new Error(`Missing dependency: ${name}`)
          },
        } as never,
      )
    }

    try {
      // First 20 jobs across multiple links, orgs, recipients, and email types receive custom text
      for (let index = 0; index < 20; index += 1) {
        const type = types[index % types.length]
        await runWithRealLimiter({
          index,
          type,
          tenantId: 'tenant-self-service',
          organizationId: `org-${index % 2}`,
          linkId: `link-${index % 4}`,
        })
        const call = sendEmail.mock.calls[sendEmail.mock.calls.length - 1][0]
        expect(call.subject).toBe(`Promo Subject ${index}`)
        expect(call.react.bodyHtml).toContain(`Promo Site ${index}`)
        expect(call.react.linkTitle).toBe(`Tenant Promo Link ${index}`)
      }

      // Jobs 20..22 (one each of start, success, error) exceed the daily limit:
      // emails still send (receipts still arrive), using built-in copy without tenant subject, body, or link title
      for (let offset = 0; offset < 3; offset += 1) {
        const index = 20 + offset
        const type = types[offset]
        await runWithRealLimiter({
          index,
          type,
          tenantId: 'tenant-self-service',
          organizationId: `org-${offset % 2}`,
          linkId: `link-over-${offset}`,
        })
        const call = sendEmail.mock.calls[sendEmail.mock.calls.length - 1][0]
        const serialized = JSON.stringify(call)
        expect(serialized).not.toContain(`Promo Subject ${index}`)
        expect(serialized).not.toContain(`Promo Site ${index}`)
        expect(serialized).not.toContain(`promo.example`)
        expect(serialized).not.toContain(`Tenant Promo Link ${index}`)
        expect(serialized).not.toContain(`Tenant Internal Name ${index}`)
        expect(serialized).not.toContain(`AttackerFirstName ${index}`)
        expect(serialized).not.toContain(`evil.test`)
        expect(call.react.bodyHtml).toBeNull()
        expect(call.react.firstName).toBe('checkout.systemEmails.common.customerFallback')
        expect(call.react.linkTitle).toBe('checkout.systemEmails.common.linkTitleFallback')

        const templatePaths = {
          start: '../../emails/PaymentStartEmail',
          success: '../../emails/PaymentSuccessEmail',
          error: '../../emails/PaymentErrorEmail',
        }
        const { default: Template } = jest.requireActual<{ default: (props: Record<string, unknown>) => ReactElement }>(templatePaths[type])
        const html = renderToStaticMarkup(Template(call.react))
        expect(html).not.toContain(`Promo Site ${index}`)
        expect(html).not.toContain(`Tenant Promo Link ${index}`)
        expect(html).not.toContain(`Tenant Internal Name ${index}`)
        expect(html).not.toContain(`AttackerFirstName ${index}`)
        expect(html).not.toContain(`evil.test`)
      }

      expect(sendEmail).toHaveBeenCalledTimes(23)

      // A second tenant is unaffected and still receives its own custom subject, body, and link title
      await runWithRealLimiter({
        index: 99,
        type: 'success',
        tenantId: 'tenant-other',
        organizationId: 'org-other',
        linkId: 'link-other',
      })
      const otherCall = sendEmail.mock.calls[sendEmail.mock.calls.length - 1][0]
      expect(otherCall.subject).toBe('Promo Subject 99')
      expect(otherCall.react.bodyHtml).toContain('Promo Site 99')
      expect(otherCall.react.linkTitle).toBe('Tenant Promo Link 99')
    } finally {
      await rateLimiter.destroy()
    }
  })
>>>>>>> 8daf128d01 (fix(checkout): enforce daily tenant custom-text budget on pay-link emails (#14635) (#14702))
})
