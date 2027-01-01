/** @jest-environment node */
import { POST as sendQuote } from '@open-mercato/core/modules/sales/api/quotes/send/route'
import { GET as getPublicQuote } from '@open-mercato/core/modules/sales/api/quotes/public/[token]/route'
import { POST as acceptQuote } from '@open-mercato/core/modules/sales/api/quotes/accept/route'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { SalesChannel, SalesOrder, SalesQuote, SalesQuoteAdjustment, SalesQuoteLine, SalesQuoteRecurrence, SalesSettings } from '@open-mercato/core/modules/sales/data/entities'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { createSalesDocumentLockKyselyFixture } from '../../commands/__tests__/salesDocumentLockFixture'
import { restoreMoney } from '@open-mercato/shared/lib/money'

const registeredGuards: MutationGuard[] = []
const mockReportError = jest.fn()
const mockInvalidateCrudCache = jest.fn()
const mockCommandBus = { execute: jest.fn() }
const mockRateLimiterService = { trustProxyDepth: 1, consume: jest.fn() }
const mockApprovalService = { getApproval: jest.fn() }
const mockRbacService = { loadAcl: jest.fn() }
const mockExternalEmailBudget = { reserve: jest.fn() }
let externalEmailBudgetAvailable = true
let externalEmailBudgetResolveError: Error | null = null
const QUOTE_SEND_USER_ID = '33333333-3333-4333-8333-333333333333'
const mockEm: Record<string, jest.Mock> = {
  fork: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
  begin: jest.fn().mockResolvedValue(undefined),
  commit: jest.fn().mockResolvedValue(undefined),
  rollback: jest.fn().mockResolvedValue(undefined),
  transactional: jest.fn().mockImplementation(async (callback: (trx: any) => Promise<unknown>) => callback(mockEm)),
  getKysely: jest.fn(() => createSalesDocumentLockKyselyFixture('quote-lock')),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

let approvalServiceAvailable = true
const approvalFactoryEms: unknown[] = []

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'commandBus') return mockCommandBus
      if (token === 'em') return mockEm
      if (token === 'rbacService') return mockRbacService
      if (token === 'externalEmailBudget') {
        if (externalEmailBudgetResolveError) throw externalEmailBudgetResolveError
        return externalEmailBudgetAvailable ? mockExternalEmailBudget : null
      }
      if (token === 'accessLogService') return null
      if (token === 'customerPurchaseApprovalService') {
        throw new Error('[test] the request-root approval service must not be used by quote acceptance')
      }
      if (token === 'customerPurchaseApprovalServiceFactory') {
        if (!approvalServiceAvailable) return null
        return (em: unknown) => {
          approvalFactoryEms.push(em)
          return mockApprovalService
        }
      }
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
  detectLocale: jest.fn().mockResolvedValue('en'),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => ({ reportError: mockReportError })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => registeredGuards),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => mockInvalidateCrudCache(...args),
}))

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/sales/quotes/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function makeAcceptRequest(body: unknown) {
  return new Request('http://localhost/api/sales/quotes/accept', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    body: JSON.stringify(body),
  })
}

afterAll(async () => {
  const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
  setRateLimiterResolver(null)
})

describe('quote send + accept flow', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    registeredGuards.length = 0
    externalEmailBudgetAvailable = true
    externalEmailBudgetResolveError = null
    mockExternalEmailBudget.reserve.mockReset()
    mockExternalEmailBudget.reserve.mockResolvedValue(null)
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    const { resolveOrganizationScopeForRequest } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: QUOTE_SEND_USER_ID,
      tenantId: '00000000-0000-4000-8000-000000000000',
      orgId: '11111111-1111-4111-8111-111111111111',
      roles: ['admin'],
    })
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: '11111111-1111-4111-8111-111111111111',
      filterIds: ['11111111-1111-4111-8111-111111111111'],
      allowedIds: ['11111111-1111-4111-8111-111111111111'],
    })
  })

  test('send sets status=sent, token and validUntil', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-1',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
    expect(res.status).toBe(200)
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      'sales.quote',
      { id: quote.id, tenantId: quote.tenantId, organizationId: quote.organizationId },
      quote.tenantId,
      'updated',
    )
    expect(quote.status).toBe('sent')
    expect(quote.acceptanceToken).toBeTruthy()
    // Stored token must be a hash, not a UUID
    expect(quote.acceptanceToken).toHaveLength(64)
    expect(quote.acceptanceToken).toMatch(/^[0-9a-f]{64}$/)
    expect(quote.validUntil).toBeInstanceOf(Date)
    // Send-state is now persisted inside em.transactional (committed before the email), not via a bare em.flush.
    expect(mockEm.transactional).toHaveBeenCalled()
    expect(mockEm.persist).toHaveBeenCalledWith(quote)
  })

  test('formats the quote total for the email locale without losing precision', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-8420',
      currencyCode: 'EUR',
      grandTotalGrossAmount: '9007199254740993.9994',
      status: 'draft',
      metadata: { customerEmail: 'customer@example.com' },
    }
    mockEm.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === SalesQuote) return quote
      if (entity === Dictionary) return { id: 'dict-1' }
      if (entity === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const { detectLocale, resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
    const translations = await resolveTranslations()
    jest.mocked(resolveTranslations).mockResolvedValueOnce(translations).mockResolvedValueOnce({
      ...translations,
      translate: (key, fallback, params) => key === 'sales.quotes.email.total'
        ? `Suma: ${params?.amount} ${params?.currency}`
        : translations.translate(key, fallback, params),
    })
    jest.mocked(detectLocale).mockResolvedValueOnce('pl')

    const response = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))

    expect(response.status).toBe(200)
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    const message = jest.mocked(sendEmail).mock.calls[0][0]
    const markup = renderToStaticMarkup(message.react as ReactElement).replace(/[\u00a0\u202f]/g, ' ')
    expect(markup).toContain('Suma: 9 007 199 254 740 993,9994 EUR')
  })

  test('delivers the committed quote to the customer selected while send waits for the row lock', async () => {
    const staleQuote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-1',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      metadata: { customerEmail: 'previous@example.com' },
    }
    const updatedQuote = {
      ...staleQuote,
      grandTotalGrossAmount: '25',
      metadata: { customerEmail: 'current@example.com' },
    }
    mockEm.findOne.mockImplementation(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) => {
      if (entity === SalesQuote) return options?.refresh ? updatedQuote : staleQuote
      if (entity === SalesQuoteRecurrence) {
        return { frequency: 'quarterly', startsOn: '2099-10-01', anchorDay: null, periodCount: 4 }
      }
      if (entity === Dictionary) return { id: 'dict-1' }
      if (entity === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    mockEm.count = jest.fn().mockResolvedValue(1)
    const { resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
    const translations = await resolveTranslations()
    const interpolatedTranslations: typeof translations = {
      ...translations,
      translate: (key, fallback, params) => (fallback ?? key).replace(/\{(\w+)\}/g, (match, name: string) => (
        String(params?.[name] ?? match)
      )),
    }
    jest.mocked(resolveTranslations)
      .mockResolvedValueOnce(interpolatedTranslations)
      .mockResolvedValueOnce(interpolatedTranslations)

    const response = await sendQuote(makeRequest({
      quoteId: staleQuote.id,
      validForDays: 14,
      cc: ['current@example.com', 'cc@example.com'],
    }))

    expect(response.status).toBe(200)
    expect(staleQuote.status).toBe('draft')
    expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({
      status: 'sent',
      metadata: {
        customerEmail: 'current@example.com',
        recipients: { cc: ['cc@example.com'] },
        sentByUserId: QUOTE_SEND_USER_ID,
      },
    }))
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(sendEmail).toHaveBeenNthCalledWith(1, expect.objectContaining({ to: 'current@example.com' }))
    expect(sendEmail).toHaveBeenNthCalledWith(2, expect.objectContaining({ to: 'cc@example.com' }))
    const primaryMessage = jest.mocked(sendEmail).mock.calls[0][0]
    const markup = renderToStaticMarkup(primaryMessage.react as ReactElement)
    expect(markup).toContain('/quote/')
    expect(markup).toContain('Total: 25 USD (per quarter)')
    expect(markup).toContain('Quarterly from Oct 1, 2099, 4 payments')
  })

  test('sends to the document\'s "Send to" address ahead of the snapshot contact (#8459)', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222223',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-2',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: {
        contact: { email: 'contact@example.com' },
        customer: { primaryEmail: 'primary@example.com' },
      },
      metadata: { customerEmail: 'accounting@example.com' },
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string } | null) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
    expect(res.status).toBe(200)
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'accounting@example.com' }))
  })

  describe('CC recipients (#8460)', () => {
    const ccQuoteId = '22222222-2222-4222-8222-222222222224'
    const acceptanceLink = /\/quote\/[0-9a-f-]{36}/i

    function arrangeCcQuote() {
      const quote = {
        id: ccQuoteId,
        tenantId: '00000000-0000-4000-8000-000000000000',
        organizationId: '11111111-1111-4111-8111-111111111111',
        quoteNumber: 'SQ-3',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        customerSnapshot: { customer: { primaryEmail: 'buyer@example.com' } },
        metadata: { customerEmail: 'buyer@example.com', note: 'keep me' } as Record<string, unknown>,
        updatedAt: new Date(),
        validUntil: null,
        sentAt: null,
        acceptanceToken: null,
      }
      mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string }) => {
        if (cls === SalesQuote) return where?.id === quote.id ? quote : null
        if (cls === Dictionary) return { id: 'dict-1' }
        if (cls === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })
      return quote
    }

    async function sentMails(): Promise<Array<{ to: string; cc?: string[]; html: string }>> {
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      return (sendEmail as jest.Mock).mock.calls.map(([options]: [{ to: string; cc?: string[]; react: ReactElement }]) => ({
        to: options.to,
        cc: options.cc,
        html: renderToStaticMarkup(options.react),
      }))
    }

    const requestBody = {
      quoteId: ccQuoteId,
      validForDays: 14,
      cc: ['purchasing@example.com', 'Buyer@example.com', 'purchasing@example.com', 'accounting@example.com'],
    }

    test('remembers the list without the primary address or duplicates', async () => {
      const quote = arrangeCcQuote()

      const res = await sendQuote(makeRequest(requestBody))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(quote.metadata).toEqual({
        customerEmail: 'buyer@example.com',
        note: 'keep me',
        recipients: { cc: ['purchasing@example.com', 'accounting@example.com'] },
        sentByUserId: QUOTE_SEND_USER_ID,
      })
    })

    test('only the main recipient gets the acceptance link', async () => {
      arrangeCcQuote()

      await sendQuote(makeRequest(requestBody))

      const mails = await sentMails()
      expect(mails.map((mail) => mail.to)).toEqual(['buyer@example.com', 'purchasing@example.com', 'accounting@example.com'])
      const [main, ...copies] = mails
      expect(main.html).toMatch(acceptanceLink)
      expect(main.html).toContain('View quote')
      expect(main.html).not.toContain('You are receiving this copy')
      for (const copy of copies) {
        expect(copy.cc).toBeUndefined()
        expect(copy.html).not.toMatch(/\/quote\//)
        expect(copy.html).not.toContain('<a ')
        expect(copy.html).not.toContain('View quote')
        expect(copy.html).toContain('Total:')
        expect(copy.html).toContain('Valid until:')
        expect(copy.html).toContain('You are receiving this copy')
      }
    })

    test('a failed copy is reported and neither fails the send nor stops the other copies', async () => {
      const quote = arrangeCcQuote()
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      const failure = new Error('provider rejected the address')
      ;(sendEmail as jest.Mock).mockImplementation(async ({ to }: { to: string }) => {
        if (to === 'purchasing@example.com') throw failure
      })

      try {
        const res = await sendQuote(makeRequest(requestBody))

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
        expect(quote.status).toBe('sent')
        expect((await sentMails()).map((mail) => mail.to)).toContain('accounting@example.com')
        expect(mockReportError).toHaveBeenCalledTimes(1)
        expect(mockReportError).toHaveBeenCalledWith(failure, expect.objectContaining({
          module: 'sales',
          code: 'sales.quote_cc_copy_failed',
          attributes: { quoteId: ccQuoteId },
        }))
      } finally {
        ;(sendEmail as jest.Mock).mockReset()
        ;(sendEmail as jest.Mock).mockResolvedValue(undefined)
      }
    })

    test('a reporter that throws on a failed copy does not fail the send or stop the other copies', async () => {
      const quote = arrangeCcQuote()
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      ;(sendEmail as jest.Mock).mockImplementation(async ({ to }: { to: string }) => {
        if (to === 'purchasing@example.com') throw new Error('provider rejected the address')
      })
      mockReportError.mockImplementationOnce(() => {
        throw new Error('telemetry backend unavailable')
      })
      const afterSuccess = jest.fn(async () => undefined)
      registeredGuards.push({
        id: 'test.after-success',
        targetEntity: '*',
        operations: ['update'],
        priority: 10,
        validate: async () => ({ ok: true, shouldRunAfterSuccess: true }),
        afterSuccess,
      } as unknown as MutationGuard)

      try {
        const res = await sendQuote(makeRequest(requestBody))

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
        expect(quote.status).toBe('sent')
        expect(mockReportError).toHaveBeenCalledTimes(1)
        expect((await sentMails()).map((mail) => mail.to)).toContain('accounting@example.com')
        expect(afterSuccess).toHaveBeenCalledTimes(1)
      } finally {
        ;(sendEmail as jest.Mock).mockReset()
        ;(sendEmail as jest.Mock).mockResolvedValue(undefined)
      }
    })

    test('a failed main mail reports the failure and sends no copies', async () => {
      arrangeCcQuote()
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error('SMTP connection refused'))

      const res = await sendQuote(makeRequest(requestBody))

      expect(res.status).toBe(400)
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'buyer@example.com' }))
    })
  })

  describe('mutation guard payload (#8460)', () => {
    const guardedQuoteId = '22222222-2222-4222-8222-222222222225'

    function arrangeGuardedQuote() {
      const quote = {
        id: guardedQuoteId,
        tenantId: '00000000-0000-4000-8000-000000000000',
        organizationId: '11111111-1111-4111-8111-111111111111',
        quoteNumber: 'SQ-4',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        customerSnapshot: { customer: { primaryEmail: 'buyer@example.com' } },
        metadata: null as Record<string, unknown> | null,
        updatedAt: new Date(),
        validUntil: null as Date | null,
        sentAt: null,
        acceptanceToken: null,
      }
      mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string }) => {
        if (cls === SalesQuote) return where?.id === quote.id ? quote : null
        if (cls === Dictionary) return { id: 'dict-1' }
        if (cls === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })
      return quote
    }

    function registerCcGuard(modifiedPayload: Record<string, unknown>) {
      registeredGuards.push({
        id: 'test.quote-cc-policy',
        targetEntity: 'sales.quote',
        operations: ['update'],
        validate: async () => ({ ok: true, modifiedPayload }),
      })
    }

    async function sentRecipients(): Promise<string[]> {
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      return (sendEmail as jest.Mock).mock.calls.map(([options]: [{ to: string }]) => options.to)
    }

    test.each([
      ['removes', [], []],
      ['rewrites', ['approved@example.com'], ['approved@example.com']],
    ])('a guard that %s the CC list decides who is stored and who gets mail', async (_label, guardedCc, expectedCc) => {
      const quote = arrangeGuardedQuote()
      registerCcGuard({ cc: guardedCc })

      const res = await sendQuote(makeRequest({
        quoteId: guardedQuoteId,
        validForDays: 14,
        cc: ['outsider@example.com'],
      }))

      expect(res.status).toBe(200)
      expect(quote.metadata).toEqual({
        recipients: { cc: expectedCc },
        sentByUserId: QUOTE_SEND_USER_ID,
      })
      const recipients = await sentRecipients()
      expect(recipients).toContain('buyer@example.com')
      expect(recipients).not.toContain('outsider@example.com')
      expect(recipients).toEqual(expect.arrayContaining(expectedCc))
    })

    test('guarded values replace the validated input everywhere', async () => {
      const quote = arrangeGuardedQuote()
      registerCcGuard({ validForDays: 3 })

      const res = await sendQuote(makeRequest({ quoteId: guardedQuoteId, validForDays: 14 }))

      expect(res.status).toBe(200)
      const expected = new Date()
      expected.setUTCDate(expected.getUTCDate() + 3)
      expect(quote.validUntil?.toISOString().slice(0, 10)).toBe(expected.toISOString().slice(0, 10))
    })

    test('configured validity and CC are passed to guards before their rewrites are applied', async () => {
      const quote = arrangeGuardedQuote()
      const findOne = mockEm.findOne.getMockImplementation()
      mockEm.findOne.mockImplementation(async (entity: unknown, where: { id?: string }) => {
        if (entity === SalesSettings) return { defaultQuoteValidityDays: 30 }
        return findOne?.(entity, where)
      })
      const validate = jest.fn(async () => ({
        ok: true,
        modifiedPayload: { validForDays: 3, cc: ['approved@example.com'] },
      }))
      registeredGuards.push({
        id: 'test.quote-validity-and-cc-policy',
        targetEntity: 'sales.quote',
        operations: ['update'],
        validate,
      })

      const response = await sendQuote(makeRequest({ quoteId: guardedQuoteId, cc: ['outsider@example.com'] }))

      expect(response.status).toBe(200)
      expect(validate).toHaveBeenCalledWith(expect.objectContaining({
        mutationPayload: expect.objectContaining({ validForDays: 30, cc: ['outsider@example.com'] }),
      }))
      const expected = new Date()
      expected.setUTCDate(expected.getUTCDate() + 3)
      expect(quote.validUntil?.toISOString().slice(0, 10)).toBe(expected.toISOString().slice(0, 10))
      expect(quote.metadata).toEqual({
        recipients: { cc: ['approved@example.com'] },
        sentByUserId: QUOTE_SEND_USER_ID,
      })
      const recipients = await sentRecipients()
      expect(recipients).toContain('approved@example.com')
      expect(recipients).not.toContain('outsider@example.com')
    })

    test('a guard rewrite is validated again and an invalid one sends nothing', async () => {
      const quote = arrangeGuardedQuote()
      registerCcGuard({ cc: ['not-an-email'] })

      const res = await sendQuote(makeRequest({ quoteId: guardedQuoteId, validForDays: 14 }))

      expect(res.status).toBe(400)
      expect(quote.status).toBe('draft')
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()
    })
  })

  test('rejects an invalid CC address', async () => {
    const res = await sendQuote(makeRequest({ quoteId: '22222222-2222-4222-8222-222222222222', validForDays: 14, cc: ['not-an-email'] }))
    expect(res.status).toBe(400)
  })

  describe('external email budget (#14952)', () => {
    const budgetQuoteId = '22222222-2222-4222-8222-222222222299'
    const tenantId = '00000000-0000-4000-8000-000000000000'
    const organizationId = '11111111-1111-4111-8111-111111111111'

    function arrangeBudgetQuote(overrides: Record<string, unknown> = {}) {
      const quote = {
        id: budgetQuoteId,
        tenantId,
        organizationId,
        quoteNumber: 'SQ-BUDGET',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        customerSnapshot: { customer: { primaryEmail: 'buyer@example.com' } },
        metadata: { customerEmail: 'buyer@example.com' } as Record<string, unknown>,
        updatedAt: new Date(),
        validUntil: null as Date | null,
        sentAt: null as Date | null,
        acceptanceToken: null as string | null,
        ...overrides,
      }
      mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string }) => {
        if (cls === SalesQuote) return where?.id === quote.id ? quote : null
        if (cls === Dictionary) return { id: 'dict-1' }
        if (cls === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })
      return quote
    }

    test('charges primary and deduplicated CC recipients with proportional windowCost before mutating or sending mail', async () => {
      arrangeBudgetQuote()

      const res = await sendQuote(makeRequest({
        quoteId: budgetQuoteId,
        validForDays: 14,
        cc: ['copy1@example.com', 'BUYER@example.com', 'copy1@example.com', 'copy2@example.com'],
      }))

      expect(res.status).toBe(200)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledTimes(1)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledWith(
        { tenantId, userId: QUOTE_SEND_USER_ID },
        ['buyer@example.com', 'copy1@example.com', 'copy2@example.com'],
        { windowCost: 3 },
      )
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(mockExternalEmailBudget.reserve.mock.invocationCallOrder[0]).toBeLessThan(
        (sendEmail as jest.Mock).mock.invocationCallOrder[0],
      )
    })

    test('returns 429 with rate-limit headers without mutating quote, flushing cache, or sending mail when budget is exhausted', async () => {
      const quote = arrangeBudgetQuote()
      const afterSuccess = jest.fn(async () => undefined)
      registeredGuards.push({
        id: 'test.after-success-budget',
        targetEntity: 'sales.quote',
        operations: ['update'],
        validate: async () => ({ ok: true, shouldRunAfterSuccess: true }),
        afterSuccess,
      } as unknown as MutationGuard)
      mockExternalEmailBudget.reserve.mockResolvedValueOnce(
        Response.json(
          { error: 'Daily external recipient limit reached. Try again tomorrow.' },
          { status: 429, headers: { 'Retry-After': '43200', 'X-RateLimit-Reset': '43200' } },
        ),
      )

      const res = await sendQuote(makeRequest({
        quoteId: budgetQuoteId,
        validForDays: 14,
        cc: ['copy@example.com'],
      }))

      expect(res.status).toBe(429)
      expect(res.headers.get('Retry-After')).toBe('43200')
      await expect(res.json()).resolves.toEqual({
        error: 'Daily external recipient limit reached. Try again tomorrow.',
      })
      expect(quote.status).toBe('draft')
      expect(quote.sentAt).toBeNull()
      expect(quote.acceptanceToken).toBeNull()
      expect(mockEm.persist).not.toHaveBeenCalled()
      expect(mockInvalidateCrudCache).not.toHaveBeenCalled()
      expect(afterSuccess).not.toHaveBeenCalled()
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()
    })

    test('fails closed with 503 and reports error when externalEmailBudget is unavailable, fails construction, or throws', async () => {
      const quote = arrangeBudgetQuote()
      externalEmailBudgetAvailable = false

      const unavailableRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(unavailableRes.status).toBe(503)
      expect(quote.status).toBe('draft')
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()

      externalEmailBudgetAvailable = true
      const resolveErr = new Error('broken di factory')
      externalEmailBudgetResolveError = resolveErr
      const diErrRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      externalEmailBudgetResolveError = null
      expect(diErrRes.status).toBe(503)
      expect(quote.status).toBe('draft')
      expect(mockReportError).toHaveBeenCalledWith(resolveErr, { module: 'sales', code: 'sales.quote_email_budget_failed' })
      expect(sendEmail).not.toHaveBeenCalled()

      mockReportError.mockClear()
      const reserveErr = new Error('db dropped')
      mockExternalEmailBudget.reserve.mockRejectedValueOnce(reserveErr)
      const errorRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(errorRes.status).toBe(503)
      expect(quote.status).toBe('draft')
      expect(mockReportError).toHaveBeenCalledWith(reserveErr, { module: 'sales', code: 'sales.quote_email_budget_failed' })
      expect(sendEmail).not.toHaveBeenCalled()
    })

    test('uses API key keyId as budget subject and fails closed for non-UUID subjects', async () => {
      arrangeBudgetQuote()
      const apiKeyId = '55555555-5555-4555-8555-555555555555'
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValueOnce({
        sub: `api_key:${apiKeyId}`,
        isApiKey: true,
        keyId: apiKeyId,
        tenantId,
        orgId: organizationId,
        roles: ['admin'],
      })

      const okRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(okRes.status).toBe(200)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledWith(
        { tenantId, userId: apiKeyId },
        ['buyer@example.com'],
        { windowCost: 1 },
      )

      ;(getAuthFromRequest as jest.Mock).mockResolvedValueOnce({
        sub: 'not-a-uuid',
        tenantId,
        orgId: organizationId,
        roles: ['admin'],
      })
      const badRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(badRes.status).toBe(503)
    })

    test('charges budget again when resending an already-sent quote', async () => {
      arrangeBudgetQuote({ status: 'sent', sentAt: new Date() })
      mockExternalEmailBudget.reserve.mockResolvedValueOnce(
        Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '60' } }),
      )

      const res = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(res.status).toBe(429)
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()
    })

    test('reserves newly changed recipient email after row lock and rejects with 429 without sending if denied', async () => {
      const staleQuote = {
        id: budgetQuoteId,
        tenantId,
        organizationId,
        quoteNumber: 'SQ-RACE',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        metadata: { customerEmail: 'old@example.com' },
        updatedAt: new Date(),
        validUntil: null,
        sentAt: null,
        acceptanceToken: null,
      }
      const updatedQuote = {
        ...staleQuote,
        metadata: { customerEmail: 'new@example.com' },
      }
      mockEm.findOne.mockImplementation(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) => {
        if (entity === SalesQuote) return options?.refresh ? updatedQuote : staleQuote
        if (entity === Dictionary) return { id: 'dict-1' }
        if (entity === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })
      mockExternalEmailBudget.reserve
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(Response.json({ error: 'Daily external recipient limit reached. Try again tomorrow.' }, { status: 429 }))

      const res = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))

      expect(res.status).toBe(429)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledTimes(2)
      expect(mockExternalEmailBudget.reserve).toHaveBeenNthCalledWith(1, { tenantId, userId: QUOTE_SEND_USER_ID }, ['old@example.com'], { windowCost: 1 })
      expect(mockExternalEmailBudget.reserve).toHaveBeenNthCalledWith(2, { tenantId, userId: QUOTE_SEND_USER_ID }, ['new@example.com'], { windowCost: 1 })
      expect(updatedQuote.status).toBe('draft')
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()
    })

    test('completes TOCTOU retry and mails the newly changed recipient when second reservation succeeds', async () => {
      const staleQuote = {
        id: budgetQuoteId,
        tenantId,
        organizationId,
        quoteNumber: 'SQ-RACE-OK',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        metadata: { customerEmail: 'old@example.com' },
        updatedAt: new Date(),
        validUntil: null,
        sentAt: null,
        acceptanceToken: null,
      }
      const updatedQuote = {
        ...staleQuote,
        metadata: { customerEmail: 'new@example.com' },
      }
      mockEm.findOne.mockImplementation(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) => {
        if (entity === SalesQuote) return options?.refresh ? updatedQuote : staleQuote
        if (entity === Dictionary) return { id: 'dict-1' }
        if (entity === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })

      const res = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))

      expect(res.status).toBe(200)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledTimes(2)
      expect(mockExternalEmailBudget.reserve).toHaveBeenNthCalledWith(1, { tenantId, userId: QUOTE_SEND_USER_ID }, ['old@example.com'], { windowCost: 1 })
      expect(mockExternalEmailBudget.reserve).toHaveBeenNthCalledWith(2, { tenantId, userId: QUOTE_SEND_USER_ID }, ['new@example.com'], { windowCost: 1 })
      expect(updatedQuote.status).toBe('sent')
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'new@example.com' }))
    })

    test('returns 409 without an extra budget burn when recipients keep changing across both lock attempts', async () => {
      const initialQuote = {
        id: budgetQuoteId,
        tenantId,
        organizationId,
        quoteNumber: 'SQ-RACE-409',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        metadata: { customerEmail: 'v1@example.com' },
        updatedAt: new Date(),
        validUntil: null,
        sentAt: null,
        acceptanceToken: null,
      }
      let refreshCount = 0
      mockEm.findOne.mockImplementation(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) => {
        if (entity === SalesQuote) {
          if (!options?.refresh) return initialQuote
          refreshCount += 1
          return { ...initialQuote, metadata: { customerEmail: `v${refreshCount + 1}@example.com` } }
        }
        return null
      })

      const res = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))

      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toMatchObject({ code: 'quote_recipients_changed' })
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledTimes(2)
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).not.toHaveBeenCalled()
    })

    test('skips pre-lock reservation when initial quote has no email and reserves once if concurrent edit adds one', async () => {
      const initialWithoutEmail = {
        id: budgetQuoteId,
        tenantId,
        organizationId,
        quoteNumber: 'SQ-ADDED-EMAIL',
        currencyCode: 'USD',
        grandTotalGrossAmount: '10',
        status: 'draft',
        statusEntryId: null,
        metadata: {},
        customerSnapshot: null,
        updatedAt: new Date(),
        validUntil: null,
        sentAt: null,
        acceptanceToken: null,
      }
      const lockedWithEmail = {
        ...initialWithoutEmail,
        metadata: { customerEmail: 'added@example.com' },
      }
      mockEm.findOne.mockImplementation(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) => {
        if (entity === SalesQuote) return options?.refresh ? lockedWithEmail : initialWithoutEmail
        if (entity === Dictionary) return { id: 'dict-1' }
        if (entity === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })

      const res = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))

      expect(res.status).toBe(200)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledTimes(1)
      expect(mockExternalEmailBudget.reserve).toHaveBeenCalledWith(
        { tenantId, userId: QUOTE_SEND_USER_ID },
        ['added@example.com'],
        { windowCost: 1 },
      )
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'added@example.com' }))
    })

    test('does not call externalEmailBudget when quote is canceled or missing an email address', async () => {
      arrangeBudgetQuote({ status: 'canceled' })
      const canceledRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(canceledRes.status).toBe(400)
      expect(mockExternalEmailBudget.reserve).not.toHaveBeenCalled()

      arrangeBudgetQuote({ metadata: {}, customerSnapshot: null })
      const missingEmailRes = await sendQuote(makeRequest({ quoteId: budgetQuoteId, validForDays: 14 }))
      expect(missingEmailRes.status).toBe(400)
      expect(mockExternalEmailBudget.reserve).not.toHaveBeenCalled()
    })
  })

  test('accept never matches a raw (unhashed) stored token — hashed lookup only (#2929)', async () => {
    const RAW_STORED_TOKEN = '77777777-7777-4777-8777-777777777777'
    const rawStoredQuote = {
      id: '66666666-6666-4666-8666-666666666666',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-RAW',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      acceptanceToken: RAW_STORED_TOKEN,
    }

    const seenWhereTokens: Array<string | undefined> = []
    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) {
        seenWhereTokens.push(where?.acceptanceToken)
        return where?.acceptanceToken === RAW_STORED_TOKEN ? rawStoredQuote : null
      }
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-raw', orderNumber: 'SO-RAW', deletedAt: null }
      return null
    })

    const res = await acceptQuote(makeAcceptRequest({ token: RAW_STORED_TOKEN }))
    expect(res.status).toBe(404)
    expect(seenWhereTokens).toEqual([hashAuthToken(RAW_STORED_TOKEN)])
    expect(seenWhereTokens).not.toContain(RAW_STORED_TOKEN)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(rawStoredQuote.status).toBe('sent')
  })

  test('public view never matches a raw (unhashed) stored token — hashed lookup only (#2929)', async () => {
    const RAW_STORED_TOKEN = '99999999-9999-4999-8999-999999999999'
    const rawStoredQuote = {
      id: 'q-raw-public',
      tenantId: '00000000-0000-4000-8000-000000000000',
      quoteNumber: 'SQ-RAW-PUB',
      currencyCode: 'USD',
      status: 'sent',
      validFrom: null,
      validUntil: null,
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
      acceptanceToken: RAW_STORED_TOKEN,
    }

    const seenWhereTokens: Array<string | undefined> = []
    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) {
        seenWhereTokens.push(where?.acceptanceToken)
        return where?.acceptanceToken === RAW_STORED_TOKEN ? rawStoredQuote : null
      }
      return null
    })
    mockEm.find.mockResolvedValue([])

    const res = await getPublicQuote(
      new Request(`http://localhost/api/sales/quotes/public/${RAW_STORED_TOKEN}`),
      { params: { token: RAW_STORED_TOKEN } } as any,
    )
    expect(res.status).toBe(404)
    expect(seenWhereTokens).toEqual([hashAuthToken(RAW_STORED_TOKEN)])
    expect(seenWhereTokens).not.toContain(RAW_STORED_TOKEN)
  })

  test('public view returns expired flag', async () => {
    const quote = {
      id: 'q-1',
      tenantId: '00000000-0000-4000-8000-000000000000',
      quoteNumber: 'SQ-1',
      currencyCode: 'USD',
      status: 'sent',
      validFrom: null,
      validUntil: new Date(Date.now() - 60_000),
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
    }
    mockEm.findOne.mockImplementation(async (entity: unknown) => entity === SalesQuote ? quote : null)
    mockEm.find.mockResolvedValue([])
    const res = await getPublicQuote(new Request('http://localhost/api/sales/quotes/public/x'), { params: { token: '00000000-0000-4000-8000-000000000000' } } as any)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ isExpired: true, isRecurrenceStarted: false })
  })

  test('accept converts quote to order', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.acceptanceToken ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-1', orderNumber: 'SO-1', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-1' }, logEntry: null })

    const res = await acceptQuote(makeAcceptRequest({ token: '00000000-0000-4000-8000-000000000000' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.orderId).toBe('order-1')
    expect(quote.status).toBe('confirmed')
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'sales.quotes.convert_to_order',
      expect.objectContaining({ input: { quoteId: quote.id } })
    )
  })

  test('accept rejects cross-site browser POSTs', async () => {
    const res = await acceptQuote(
      new Request('http://localhost/api/sales/quotes/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://evil.example',
        },
        body: JSON.stringify({ token: '00000000-0000-4000-8000-000000000000' }),
      })
    )

    expect(res.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  test('accept returns 429 when public endpoint rate limit is exceeded', async () => {
    mockRateLimiterService.consume.mockResolvedValueOnce({
      allowed: false,
      remainingPoints: 0,
      msBeforeNext: 60_000,
    })

    const res = await acceptQuote(
      new Request('http://localhost/api/sales/quotes/accept', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({ token: '00000000-0000-4000-8000-000000000000' }),
      })
    )

    expect(res.status).toBe(429)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })
})

describe('public view - tenant isolation (fix: cross-tenant auth returns 404)', () => {
  const TENANT_ID = '00000000-0000-4000-8000-000000000000'
  const OTHER_TENANT_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
  const TOKEN = '00000000-0000-4000-8000-000000000001'

  const baseQuote = {
    id: 'q-tenant-test',
    tenantId: TENANT_ID,
    quoteNumber: 'SQ-T1',
    currencyCode: 'USD',
    status: 'sent',
    validFrom: null,
    validUntil: null,
    subtotalNetAmount: '0',
    subtotalGrossAmount: '0',
    discountTotalAmount: '0',
    taxTotalAmount: '0',
    grandTotalNetAmount: '0',
    grandTotalGrossAmount: '0',
  }

  function makePublicReq() {
    return new Request(`http://localhost/api/sales/quotes/public/${TOKEN}`)
  }

  function makePublicCtx() {
    return { params: { token: TOKEN } } as any
  }

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.findOne.mockImplementation(async (entity: unknown) => entity === SalesQuote ? { ...baseQuote } : null)
    mockEm.find.mockResolvedValue([])
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
  })

  test('unauthenticated request returns quote (200)', async () => {
    const res = await getPublicQuote(makePublicReq(), makePublicCtx())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.quote.quoteNumber).toBe('SQ-T1')
  })

  test('authenticated same-tenant request returns quote (200)', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: TENANT_ID })

    const res = await getPublicQuote(makePublicReq(), makePublicCtx())
    expect(res.status).toBe(200)
  })

  test('authenticated cross-tenant request returns 404', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: OTHER_TENANT_ID })

    const res = await getPublicQuote(makePublicReq(), makePublicCtx())
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error).toBeTruthy()
  })
})

describe('accept - tenant isolation (fix: tenantId scoped in lookup + encryption scope)', () => {
  const TENANT_ID = '00000000-0000-4000-8000-000000000000'
  const OTHER_TENANT_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-000000000002'

  // Fresh quote per test — the route mutates quote.status to 'confirmed' so it must not be shared
  let quote: Record<string, unknown>

  function makeAcceptReq() {
    return makeAcceptRequest({ token: ACCEPTANCE_TOKEN })
  }

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-sec-1' } })
    // Recreate quote each test so route mutations (status → 'confirmed') don't leak
    quote = {
      id: '55555555-5555-4555-8555-555555555555',
      tenantId: TENANT_ID,
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-SEC-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }
    // Simulate DB: token stored hashed at rest; honour tenantId in where clause (cross-tenant lookup returns null)
    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) {
        if (where?.tenantId && where.tenantId !== TENANT_ID) return null
        return where?.acceptanceToken === hashAuthToken(ACCEPTANCE_TOKEN) ? quote : null
      }
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-sec-1', orderNumber: 'SO-SEC-1', deletedAt: null }
      return null
    })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
  })

  test('unauthenticated accept succeeds (no tenantId filter applied)', async () => {
    const res = await acceptQuote(makeAcceptReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.orderId).toBe('order-sec-1')
  })

  test('accept surfaces the status and body of an interceptor rejection that carries one', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(
      new CommandInterceptorError('Missing required fields', {
        status: 422,
        body: { error: 'Missing required fields', missingFields: ['vatId'] },
      }),
    )

    const res = await acceptQuote(makeAcceptReq())

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({
      error: 'Missing required fields',
      missingFields: ['vatId'],
    })
  })

  test('accept keeps the generic 400 when an interceptor rejection carries no status', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const res = await acceptQuote(makeAcceptReq())

    expect(res.status).toBe(400)
    const body = await res.json() as { error?: string }
    expect(body.error).toBeTruthy()
    expect(body).not.toHaveProperty('missingFields')
  })

  test('same-tenant auth accepts quote (200)', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: TENANT_ID })

    const res = await acceptQuote(makeAcceptReq())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.orderId).toBe('order-sec-1')
  })

  test('cross-tenant auth returns 404 — tenantId included in lookup filter', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: OTHER_TENANT_ID })

    const res = await acceptQuote(makeAcceptReq())
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error).toBeTruthy()
  })

  test('authenticated accept passes tenantId in the em.findOne where clause', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ tenantId: TENANT_ID })

    let capturedWhere: Record<string, unknown> | null = null
    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) {
        capturedWhere = where
        return where?.acceptanceToken === hashAuthToken(ACCEPTANCE_TOKEN) ? quote : null
      }
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-sec-1', orderNumber: 'SO-SEC-1', deletedAt: null }
      return null
    })

    await acceptQuote(makeAcceptReq())
    expect(capturedWhere?.tenantId).toBe(TENANT_ID)
  })
})

describe('accept - TOCTOU concurrency guard', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-000000000099'

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
  })

  test('accept uses pessimistic write lock and transaction to prevent TOCTOU', async () => {
    const quote = {
      id: '77777777-7777-4777-8777-777777777777',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-LOCK-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    let transactionalCallbackExecuted = false
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => {
      transactionalCallbackExecuted = true
      return callback(mockEm)
    }) as any

    const findOneOptions: Array<Record<string, unknown>> = []
    mockEm.findOne.mockImplementation(async (cls: any, _where: any, opts?: any) => {
      if (opts) findOneOptions.push(opts)
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-lock-1', orderNumber: 'SO-LOCK-1', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-lock-1' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    expect(transactionalCallbackExecuted).toBe(true)
    expect(mockEm.transactional).toHaveBeenCalled()

    const lockOption = findOneOptions.find(opt => opt.lockMode !== undefined)
    expect(lockOption).toBeDefined()
    expect(lockOption!.lockMode).toBe(LockMode.PESSIMISTIC_WRITE)
  })

  test('second concurrent accept is rejected by status check under lock', async () => {
    const quote = {
      id: '88888888-8888-4888-8888-888888888888',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-RACE-1',
      status: 'confirmed',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => {
      return callback(mockEm)
    }) as any

    mockEm.findOne.mockImplementation(async (cls: any) => {
      if (cls === SalesQuote) return quote
      return null
    })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(400)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })
})

describe('accept - atomic conversion (fix: #1415, #2114)', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-000000000003'

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
  })

  test('runs the conversion inside the locking transaction with no out-of-band compensating write on failure', async () => {
    const quote = {
      id: '99999999-9999-4999-8999-999999999999',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-REVERT-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    // The conversion must be attempted *inside* the transaction callback so a
    // failure rolls back the status flip together with any partial order. We
    // assert the command bus is invoked while the transaction is open and that
    // no second compensating flush runs afterwards — the DB rollback (proven by
    // the integration test) restores the quote, so #2114's unlocked compensating
    // write is gone.
    let insideTransaction = false
    let convertCalledInsideTransaction = false
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => {
      insideTransaction = true
      try {
        return await callback(mockEm)
      } finally {
        insideTransaction = false
      }
    }) as any

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) {
        if (where?.acceptanceToken) return quote
        if (where?.id === quote.id) return quote
        return null
      }
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      return null
    })

    mockCommandBus.execute.mockImplementation(async () => {
      convertCalledInsideTransaction = insideTransaction
      throw new Error('Conversion failed')
    })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(400)
    expect(convertCalledInsideTransaction).toBe(true)
    expect(mockEm.transactional).toHaveBeenCalledTimes(1)
    // Only the in-transaction status-flip flush ran; the removed compensating
    // path would have produced a second flush.
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
  })

  test('passes the transactional EM to convert_to_order so the command joins the same transaction', async () => {
    const quote = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-ATOMIC-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    const trxSentinel: Record<string, unknown> = { __trx: true }
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => callback(trxSentinel)) as any

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.acceptanceToken ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: quote.id, orderNumber: 'SO-ATOMIC-1', deletedAt: null }
      return null
    })
    // The route flips the quote and flushes through the transactional EM.
    trxSentinel.findOne = mockEm.findOne
    trxSentinel.persist = mockEm.persist
    trxSentinel.flush = mockEm.flush
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: quote.id } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    const [commandId, options] = mockCommandBus.execute.mock.calls[0]
    expect(commandId).toBe('sales.quotes.convert_to_order')
    expect(options.ctx.transactionalEm).toBe(trxSentinel)
  })
})

describe('send - commits send-state before email delivery (fix: #2336, supersedes #1415)', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    externalEmailBudgetAvailable = true
    externalEmailBudgetResolveError = null
    mockExternalEmailBudget.reserve.mockReset()
    mockExternalEmailBudget.reserve.mockResolvedValue(null)
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => callback(mockEm)) as any
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveOrganizationScopeForRequest } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: QUOTE_SEND_USER_ID,
      tenantId: '00000000-0000-4000-8000-000000000000',
      orgId: '11111111-1111-4111-8111-111111111111',
      roles: ['admin'],
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: '11111111-1111-4111-8111-111111111111',
      filterIds: ['11111111-1111-4111-8111-111111111111'],
      allowedIds: ['11111111-1111-4111-8111-111111111111'],
    })
  })

  test('keeps the committed send-state when email delivery fails', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-NOEMAIL-1',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(new Error('SMTP connection refused'))

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
    // A failed email surfaces as an error to the caller so they know the customer was not notified...
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'Quote marked as sent, but the email could not be delivered.',
      quoteSent: true,
    })
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(), 'sales.quote',
      { id: quote.id, tenantId: quote.tenantId, organizationId: quote.organizationId },
      quote.tenantId, 'updated',
    )
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ delivery: 'sync' }))
    // ...but the acceptance token was already committed durably before the email, so the send-state is NOT rolled back.
    expect(mockEm.transactional).toHaveBeenCalled()
    expect(quote.status).toBe('sent')
    expect(quote.acceptanceToken).toBeTruthy()
  })

  test('commits send-state before sending the email', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-OK-1',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const callOrder: string[] = []
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => {
      const result = await callback(mockEm)
      callOrder.push('commit')
      return result
    }) as any

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    mockInvalidateCrudCache.mockImplementationOnce(async () => { callOrder.push('invalidateCache') })
    ;(sendEmail as jest.Mock).mockImplementation(async () => {
      callOrder.push('sendEmail')
    })

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
    expect(res.status).toBe(200)
    expect(callOrder.indexOf('commit')).toBeGreaterThanOrEqual(0)
    expect(callOrder.indexOf('commit')).toBeLessThan(callOrder.indexOf('invalidateCache'))
    expect(callOrder.indexOf('invalidateCache')).toBeLessThan(callOrder.indexOf('sendEmail'))
  })

  test('a cache backend that rejects the list invalidation is reported and the quote is still mailed', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-CACHE-1',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string } | undefined) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    const cacheFailure = new Error('deleteByTags rejected: cache backend unavailable')
    mockInvalidateCrudCache.mockRejectedValueOnce(cacheFailure)
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    ;(sendEmail as jest.Mock).mockResolvedValue(undefined)

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))

    expect(res.status).toBe(200)
    expect(quote.status).toBe('sent')
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'test@example.com' }))
    expect(mockReportError).toHaveBeenCalledWith(
      cacheFailure,
      expect.objectContaining({ code: 'sales.quote_send_cache_invalidation_failed' }),
    )
  })

  test('a reporter that throws on the failed invalidation still lets the quote go out', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-CACHE-2',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }

    mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string } | undefined) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })

    mockInvalidateCrudCache.mockRejectedValueOnce(new Error('deleteByTags rejected: cache backend unavailable'))
    mockReportError.mockImplementationOnce(() => {
      throw new Error('telemetry sink unavailable')
    })
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    ;(sendEmail as jest.Mock).mockResolvedValue(undefined)

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))

    expect(res.status).toBe(200)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'test@example.com' }))
  })

  function draftQuoteFixture(quoteNumber: string) {
    return {
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber,
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'test@example.com' } },
      metadata: null,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    }
  }

  function serveQuote(quote: { id: string }) {
    mockEm.findOne.mockImplementation(async (cls: unknown, where: { id?: string } | undefined) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })
  }

  test('mails the quote while the cache invalidation is still pending', async () => {
    const quote = draftQuoteFixture('SQ-CACHE-3')
    serveQuote(quote)

    let settleInvalidation: () => void = () => undefined
    mockInvalidateCrudCache.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        settleInvalidation = resolve
      }),
    )
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    let invalidationSettledBeforeDelivery: boolean | null = null
    let invalidationSettled = false
    ;(sendEmail as jest.Mock).mockImplementation(async () => {
      invalidationSettledBeforeDelivery = invalidationSettled
    })

    const pendingResponse = sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
    while ((sendEmail as jest.Mock).mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    invalidationSettled = true
    settleInvalidation()
    const res = await pendingResponse

    expect(res.status).toBe(200)
    expect(invalidationSettledBeforeDelivery).toBe(false)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'test@example.com' }))
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('a cache invalidation that never settles is abandoned after the deadline and reported', async () => {
    const quote = draftQuoteFixture('SQ-CACHE-4')
    serveQuote(quote)

    mockInvalidateCrudCache.mockReturnValueOnce(new Promise<void>(() => undefined))
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    ;(sendEmail as jest.Mock).mockResolvedValue(undefined)

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    try {
      const pendingResponse = sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))
      while ((sendEmail as jest.Mock).mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve))
      }
      await jest.advanceTimersByTimeAsync(2000)
      const res = await pendingResponse

      expect(res.status).toBe(200)
      expect(quote.status).toBe('sent')
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ code: 'sales.quote_send_cache_invalidation_timed_out' }),
      )
    } finally {
      jest.useRealTimers()
    }
  })

  test('a failed delivery still flushes the quotes list cache', async () => {
    const quote = draftQuoteFixture('SQ-CACHE-5')
    serveQuote(quote)

    mockInvalidateCrudCache.mockResolvedValueOnce(undefined)
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    ;(sendEmail as jest.Mock).mockRejectedValue(new Error('email down'))

    const res = await sendQuote(makeRequest({ quoteId: quote.id, validForDays: 14 }))

    expect(res.status).toBe(400)
    expect(quote.status).toBe('sent')
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
  })
})

describe('quote editing invalidates sent token', () => {
  test('updating a sent quote clears token and reverts status to draft', async () => {
    // Registers commands (including sales.quotes.update) into the global command registry.
    await import('@open-mercato/core/modules/sales/commands/documents')

    const handler = commandRegistry.get<any, any>('sales.quotes.update')
    expect(handler).toBeTruthy()

    const quote: any = {
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      status: 'sent',
      statusEntryId: 'entry-sent',
      acceptanceToken: '44444444-4444-4444-8444-444444444444',
      sentAt: new Date(),
      currencyCode: 'USD',
      updatedAt: new Date(),
    }

    mockEm.fork.mockReturnValue(mockEm)
    mockEm.findOne.mockImplementation(async (cls: any, where: any) => {
      if (cls === SalesQuote) return where?.id === quote.id ? quote : null
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-draft' }
      return null
    })
    mockEm.flush.mockResolvedValue(undefined)

    const ctx: any = {
      container: {
        resolve: (token: string) =>
          token === 'dataEngine'
            ? { markOrmEntityChange: jest.fn() }
            : token === 'em'
              ? mockEm
              : null,
      },
      auth: { sub: 'user-1', tenantId: quote.tenantId, orgId: quote.organizationId },
      organizationScope: null,
      selectedOrganizationId: quote.organizationId,
      organizationIds: [quote.organizationId],
    }

    await handler!.execute({ id: quote.id, comment: 'updated' }, ctx)

    expect(quote.acceptanceToken).toBeNull()
    expect(quote.sentAt).toBeNull()
    expect(quote.status).toBe('draft')
    expect(quote.statusEntryId).toBe('entry-draft')
  })

  const TENANT_ID = '00000000-0000-4000-8000-000000000000'
  const ORG_ID = '11111111-1111-4111-8111-111111111111'
  const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
  const LINE_ID = '55555555-5555-4555-8555-555555555555'
  const ADJUSTMENT_ID = '66666666-6666-4666-8666-666666666666'

  function createGraphTestFixture(status: string | null = 'sent') {
    const initialUpdatedAt = new Date('2026-08-01T10:00:00.000Z')
    const quote = Object.assign(new SalesQuote(), {
      id: QUOTE_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13942',
      status,
      statusEntryId: status === 'sent' ? 'entry-sent' : `entry-${status ?? 'none'}`,
      acceptanceToken: status === 'sent' ? 'hashed-customer-token' : null,
      sentAt: status === 'sent' ? new Date('2026-08-01T09:00:00.000Z') : null,
      currencyCode: 'USD',
      subtotalNetAmount: '100',
      subtotalGrossAmount: '100',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '100',
      grandTotalGrossAmount: '100',
      lineItemCount: 1,
      updatedAt: initialUpdatedAt,
    })
    const existingLine = Object.assign(new SalesQuoteLine(), {
      id: LINE_ID,
      quote,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      lineNumber: 1,
      kind: 'product',
      name: 'Original item',
      quantity: '1',
      currencyCode: 'USD',
      unitPriceNet: '100',
      unitPriceGross: '100',
      discountAmount: '0',
      discountPercent: '0',
      taxRate: '0',
      taxAmount: '0',
      totalNetAmount: '100',
      totalGrossAmount: '100',
    })
    const existingAdjustment = Object.assign(new SalesQuoteAdjustment(), {
      id: ADJUSTMENT_ID,
      quote,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      scope: 'order',
      kind: 'surcharge',
      label: 'Handling',
      rate: '0',
      amountNet: '10',
      amountGross: '10',
      currencyCode: 'USD',
      position: 0,
    })
    const graphEm: any = {
      fork: () => graphEm,
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      isInTransaction: () => true,
      findOne: jest.fn(async (cls: any, where: any) => {
        if (cls === SalesQuote) return where?.id === QUOTE_ID ? quote : null
        if (cls === Dictionary) return { id: 'dict-1' }
        if (cls === DictionaryEntry) return { id: 'entry-draft' }
        return null
      }),
      find: jest.fn(async (cls: any) => {
        if (cls === SalesQuoteLine) return [existingLine]
        if (cls === SalesQuoteAdjustment) return [existingAdjustment]
        return []
      }),
      getKysely: () => createSalesDocumentLockKyselyFixture(QUOTE_ID),
      count: jest.fn(async () => 0),
      create: jest.fn((cls: any, data: Record<string, unknown>) => Object.assign(new cls(), data)),
      persist: jest.fn(),
      remove: jest.fn(),
      flush: jest.fn(async () => {}),
      clear: jest.fn(),
    }
    const calcService = new DefaultSalesCalculationService(null)
    const ctx: any = {
      container: {
        resolve: (token: string) => {
          if (token === 'em') return graphEm
          if (token === 'salesCalculationService') return calcService
          if (token === 'dataEngine') return { markOrmEntityChange: jest.fn() }
          if (token === 'eventBus') return { emitEvent: jest.fn(async () => {}) }
          return null
        },
      },
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    }
    return { quote, initialUpdatedAt, ctx }
  }

  test.each([
    [
      'line create (sales.quotes.lines.upsert)',
      'sales.quotes.lines.upsert',
      {
        body: {
          quoteId: QUOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          currencyCode: 'USD',
          kind: 'product',
          name: 'Added item',
          quantity: 1,
          unitPriceNet: 800,
          unitPriceGross: 800,
          taxRate: 0,
        },
      },
    ],
    [
      'line update (sales.quotes.lines.upsert)',
      'sales.quotes.lines.upsert',
      {
        body: {
          id: LINE_ID,
          quoteId: QUOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          currencyCode: 'USD',
          kind: 'product',
          name: 'Repriced item',
          quantity: 1,
          unitPriceNet: 900,
          unitPriceGross: 900,
          taxRate: 0,
        },
      },
    ],
    [
      'line delete (sales.quotes.lines.delete)',
      'sales.quotes.lines.delete',
      { body: { id: LINE_ID, quoteId: QUOTE_ID } },
    ],
    [
      'adjustment create (sales.quotes.adjustments.upsert)',
      'sales.quotes.adjustments.upsert',
      {
        body: {
          quoteId: QUOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          scope: 'order',
          kind: 'surcharge',
          label: 'Rush fee',
          amountNet: 50,
          amountGross: 50,
          currencyCode: 'USD',
        },
      },
    ],
    [
      'adjustment update (sales.quotes.adjustments.upsert)',
      'sales.quotes.adjustments.upsert',
      {
        body: {
          id: ADJUSTMENT_ID,
          quoteId: QUOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          scope: 'order',
          kind: 'surcharge',
          label: 'Higher handling fee',
          amountNet: 75,
          amountGross: 75,
          currencyCode: 'USD',
        },
      },
    ],
    [
      'adjustment delete (sales.quotes.adjustments.delete)',
      'sales.quotes.adjustments.delete',
      { body: { id: ADJUSTMENT_ID, quoteId: QUOTE_ID } },
    ],
  ])('%s invalidates a sent quote acceptance token, reverts status to draft, and advances updatedAt', async (_label, commandId, input) => {
    await import('@open-mercato/core/modules/sales/commands/documents')
    const handler = commandRegistry.get<any, any>(commandId)
    expect(handler).toBeTruthy()

    const { quote, initialUpdatedAt, ctx } = createGraphTestFixture('sent')
    await handler!.execute(input, ctx)

    expect(quote.acceptanceToken).toBeNull()
    expect(quote.sentAt).toBeNull()
    expect(quote.status).toBe('draft')
    expect(quote.statusEntryId).toBe('entry-draft')
    expect(quote.updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime())
  })

  test('line edit on a non-sent quote keeps its existing status intact', async () => {
    await import('@open-mercato/core/modules/sales/commands/documents')
    const handler = commandRegistry.get<any, any>('sales.quotes.lines.upsert')
    expect(handler).toBeTruthy()

    const { quote, ctx } = createGraphTestFixture('approved')
    await handler!.execute(
      {
        body: {
          id: LINE_ID,
          quoteId: QUOTE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          currencyCode: 'USD',
          kind: 'product',
          name: 'Updated while approved',
          quantity: 1,
          unitPriceNet: 120,
          unitPriceGross: 120,
          taxRate: 0,
        },
      },
      ctx,
    )

    expect(quote.status).toBe('approved')
    expect(quote.statusEntryId).toBe('entry-approved')
    expect(quote.acceptanceToken).toBeNull()
  })
})

describe('public quote updatedAt and accept version check (#13942)', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-000000013942'
  const VIEWED_AT = new Date('2026-12-27T04:00:00.000Z')
  const UPDATED_AT = new Date('2026-12-27T04:05:00.000Z')

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
  })

  function makeVersionedQuote(updatedAt: Date = VIEWED_AT) {
    return {
      id: '99999999-9999-4999-8999-000000013942',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-13942',
      currencyCode: 'USD',
      validFrom: null,
      validUntil: new Date(Date.now() + 60_000),
      status: 'sent',
      statusEntryId: 'entry-sent',
      subtotalNetAmount: '100.00',
      subtotalGrossAmount: '100.00',
      discountTotalAmount: '0.00',
      taxTotalAmount: '0.00',
      grandTotalNetAmount: '100.00',
      grandTotalGrossAmount: '100.00',
      updatedAt,
    }
  }

  test('GET /api/sales/quotes/public/[token] returns quote.updatedAt as an ISO string', async () => {
    const quote = makeVersionedQuote(VIEWED_AT)
    mockEm.findOne.mockImplementation(async (cls: any) => (cls === SalesQuote ? quote : null))
    mockEm.find.mockResolvedValue([])

    const res = await getPublicQuote(
      new Request(`http://localhost/api/sales/quotes/public/${ACCEPTANCE_TOKEN}`),
      { params: { token: ACCEPTANCE_TOKEN } },
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.quote.updatedAt).toBe(VIEWED_AT.toISOString())
  })

  test('POST /api/sales/quotes/accept returns 409 quote_changed when expectedUpdatedAt differs from current updatedAt', async () => {
    const quote = makeVersionedQuote(UPDATED_AT)
    mockEm.findOne.mockImplementation(async (cls: any) => (cls === SalesQuote ? quote : null))

    const res = await acceptQuote(
      makeAcceptRequest({ token: ACCEPTANCE_TOKEN, expectedUpdatedAt: VIEWED_AT.toISOString() }),
    )

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'quote_changed' })
    expect(quote.status).toBe('sent')
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  test('POST /api/sales/quotes/accept succeeds when expectedUpdatedAt matches current updatedAt (including offset spelling)', async () => {
    const quote = makeVersionedQuote(VIEWED_AT)
    mockEm.findOne.mockImplementation(async (cls: any) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13942', orderNumber: 'SO-13942', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13942' } })

    const res = await acceptQuote(
      makeAcceptRequest({ token: ACCEPTANCE_TOKEN, expectedUpdatedAt: '2026-12-27T06:00:00.000+02:00' }),
    )

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ orderId: 'order-13942', orderNumber: 'SO-13942' })
    expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
  })

  test('POST /api/sales/quotes/accept rejects malformed expectedUpdatedAt with 400', async () => {
    const res = await acceptQuote(
      makeAcceptRequest({ token: ACCEPTANCE_TOKEN, expectedUpdatedAt: 'not-a-timestamp' }),
    )

    expect(res.status).toBe(400)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  test('POST /api/sales/quotes/accept stays backward-compatible when expectedUpdatedAt is omitted', async () => {
    const quote = makeVersionedQuote(UPDATED_AT)
    mockEm.findOne.mockImplementation(async (cls: any) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-compat', orderNumber: 'SO-COMPAT', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-compat' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ orderId: 'order-compat', orderNumber: 'SO-COMPAT' })
  })
})

// ---------------------------------------------------------------------------
// Regression: quote double-acceptance prevention — no non-transactional fallback (issue #1414)
// ---------------------------------------------------------------------------

describe('accept - always uses em.transactional (no fallback)', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-0000000014a0'

  beforeEach(async () => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
  })

  test('accept calls em.transactional unconditionally — no non-transactional fallback path', async () => {
    const quote = {
      id: '99999999-9999-4999-8999-999999999999',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-TX-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
    }

    let transactionalUsed = false
    mockEm.transactional = jest.fn(async (callback: (trx: any) => Promise<unknown>) => {
      transactionalUsed = true
      return callback(mockEm)
    }) as any

    mockEm.findOne.mockImplementation(async (cls: any) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-tx-1', orderNumber: 'SO-TX-1', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-tx-1' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)
    expect(transactionalUsed).toBe(true)
    expect(mockEm.findOne).not.toHaveBeenCalledWith(
      SalesQuote,
      expect.anything(),
      expect.not.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE })
    )
  })
})

describe('configured quote-send fallback (#8140)', () => {
  it.each([{ requested: undefined, expected: 30 }, { requested: 7, expected: 7 }, { requested: null, expected: null }, { requested: 0, expected: null }, { requested: 366, expected: null }])(
    'uses configured validity only when omitted: $requested', async ({ requested, expected }) => {
      jest.clearAllMocks()
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveOrganizationScopeForRequest } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
      jest.mocked(sendEmail).mockResolvedValue(undefined)
      const tenantId = '00000000-0000-4000-8000-000000000000'
      const organizationId = '11111111-1111-4111-8111-111111111111'
      externalEmailBudgetAvailable = true
      mockExternalEmailBudget.reserve.mockReset()
      mockExternalEmailBudget.reserve.mockResolvedValue(null)
      jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: QUOTE_SEND_USER_ID, tenantId, orgId: organizationId })
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({ selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId] })
      mockEm.fork.mockReturnValue(mockEm)
      const quote = {
        id: '22222222-2222-4222-8222-222222222222', tenantId, organizationId,
        quoteNumber: 'SQ-8140', currencyCode: 'USD', grandTotalGrossAmount: '10',
        status: 'draft', statusEntryId: null, customerSnapshot: { customer: { primaryEmail: 'test@example.test' } },
        metadata: null, updatedAt: new Date(), validUntil: new Date(Date.now() + 86400000), sentAt: null, acceptanceToken: null,
      }
      let settingsReads = 0
      mockEm.findOne.mockImplementation(async (entity: unknown, where: object) => {
        if (entity === SalesQuote) return quote
        if (entity === SalesSettings) {
          settingsReads += 1
          expect(where).toMatchObject({ tenantId, organizationId })
          return { defaultQuoteValidityDays: 30 }
        }
        if (entity === Dictionary) return { id: 'dict-1' }
        if (entity === DictionaryEntry) return { id: 'entry-sent' }
        return null
      })
      const before = Date.now()
      const response = await sendQuote(makeRequest({ quoteId: quote.id, ...(requested === undefined ? {} : { validForDays: requested }) }))
      if (expected === null) {
        expect(response.status).toBe(400)
        expect(settingsReads).toBe(0)
        expect(mockEm.transactional).not.toHaveBeenCalled()
        expect(mockEm.persist).not.toHaveBeenCalled()
        expect(sendEmail).not.toHaveBeenCalled()
      } else {
        expect(response.status).toBe(200)
        expect(Math.round((quote.validUntil.getTime() - before) / 86400000)).toBe(expected)
        expect(settingsReads).toBe(requested === undefined ? 1 : 0)
      }
    },
  )
})

describe('accept - re-checks the approval bound to a checkout quote', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-0000000d23a0'
  const APPROVAL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const CART_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const COMPANY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const BUYER_ENTITY_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

  function eur(amount: string) {
    return { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }
  }

  function makeRequirement(overrides: Record<string, unknown> = {}) {
    return {
      required: true,
      approvalId: APPROVAL_ID,
      approvalSubjectType: 'cart',
      approvalSubjectId: CART_ID,
      approvalCustomerId: COMPANY_ID,
      buyerCustomerEntityId: BUYER_ENTITY_ID,
      quotedShippingGross: eur('5'),
      recordedAt: '2026-12-18T00:00:00.000Z',
      ...overrides,
    }
  }

  function makeApproval(overrides: Record<string, unknown> = {}, amount = '615.00', currencyCode = 'EUR') {
    return {
      id: APPROVAL_ID,
      status: 'approved',
      amountGross: restoreMoney({ amount, currencyCode, currencyDecimalPlaces: 2 }),
      subjectType: 'cart',
      subjectId: CART_ID,
      customerId: COMPANY_ID,
      ...overrides,
    }
  }

  function makeFlaggedQuote(overrides: Record<string, unknown> = {}) {
    return {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      tenantId: '00000000-0000-4000-8000-000000000000',
      organizationId: '11111111-1111-4111-8111-111111111111',
      quoteNumber: 'SQ-APPROVAL-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      currencyCode: 'EUR',
      grandTotalGrossAmount: '620.00',
      totalsSnapshot: { shippingGrossAmount: 5 },
      customerEntityId: BUYER_ENTITY_ID,
      metadata: { sourceModule: 'checkout' },
      approvalRequirement: makeRequirement(),
      ...overrides,
    }
  }

  function mockConvertibleQuote(quote: Record<string, unknown>, orderId: string) {
    mockEm.findOne.mockImplementation(async (cls: any) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: orderId, orderNumber: `SO-${orderId}`, deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId } })
  }

  async function expectAccepted(quote: Record<string, unknown>, orderId: string) {
    mockConvertibleQuote(quote, orderId)
    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)
    expect(quote.status).toBe('confirmed')
    return res
  }

  async function expectRefusedWithApproval(quote: Record<string, unknown>) {
    mockEm.findOne.mockImplementation(async (cls: any) => (cls === SalesQuote ? quote : null))
    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body).toEqual({
      error: 'This quote needs approval for its current total before it can be accepted. Please contact the seller.',
      code: 'quote_requires_approval',
    })
    expect(quote.status).toBe('sent')
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  }

  beforeEach(async () => {
    jest.clearAllMocks()
    approvalServiceAvailable = true
    approvalFactoryEms.length = 0
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
  })

  test('refuses with 409 quote_requires_approval when no approval ever existed', async () => {
    mockApprovalService.getApproval.mockResolvedValue(null)
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('refuses when the approval is in another currency', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({}, '615.00', 'USD'))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('fails closed when customer_groups is not registered', async () => {
    approvalServiceAvailable = false
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('refuses an approval that belongs to another company', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({ customerId: 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0' }))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('refuses an approval issued for another subject', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({ subjectId: 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0' }))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('refuses when the quote was re-targeted to another customer after the requirement was recorded', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectRefusedWithApproval(makeFlaggedQuote({ customerEntityId: 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0' }))
  })

  test('ignores metadata tampering: metadata.pendingApproval.required=false does not clear the requirement', async () => {
    mockApprovalService.getApproval.mockResolvedValue(null)
    await expectRefusedWithApproval(
      makeFlaggedQuote({ metadata: { sourceModule: 'checkout', pendingApproval: { required: false, approvalId: null } } }),
    )
  })

  test('does not gate a quote whose metadata carries pendingApproval but has no protected requirement', async () => {
    await expectAccepted(
      makeFlaggedQuote({
        approvalRequirement: null,
        metadata: { sourceModule: 'checkout', pendingApproval: { required: true, approvalId: APPROVAL_ID } },
      }),
      'order-metadata-only',
    )
    expect(mockApprovalService.getApproval).not.toHaveBeenCalled()
  })

  test('fails closed for a malformed protected requirement', async () => {
    await expectRefusedWithApproval(makeFlaggedQuote({ approvalRequirement: { required: 'no' } }))
  })

  test('refuses a pending approval past its expiry (the service reports it expired)', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({ status: 'expired' }))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('fails closed with the generic 400 and a rollback when the approval lookup throws', async () => {
    const quote = makeFlaggedQuote()
    mockApprovalService.getApproval.mockRejectedValue(new Error('[test] approval storage unavailable'))
    mockEm.findOne.mockImplementation(async (cls: any) => (cls === SalesQuote ? quote : null))
    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(400)
    expect(quote.status).toBe('sent')
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  test('refuses a pending approval', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({ status: 'pending' }))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('reads the approval through the acceptance transaction EntityManager, never the request-root service', async () => {
    const quote = makeFlaggedQuote()
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectAccepted(quote, 'order-approval-1')
    expect(approvalFactoryEms).toEqual([mockEm])
    expect(mockApprovalService.getApproval).toHaveBeenCalledWith({
      scope: { tenantId: quote.tenantId, organizationId: quote.organizationId },
      approvalId: APPROVAL_ID,
    })
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'sales.quotes.convert_to_order',
      expect.objectContaining({ input: { quoteId: quote.id } }),
    )
  })

  test('does not run the gate for a quote with no recorded requirement (staff-authored quote)', async () => {
    await expectAccepted(makeFlaggedQuote({ approvalRequirement: null, metadata: null }), 'order-approval-2')
    expect(mockApprovalService.getApproval).not.toHaveBeenCalled()
  })

  test('does not run the gate when the protected requirement says approval is not required', async () => {
    await expectAccepted(makeFlaggedQuote({ approvalRequirement: makeRequirement({ required: false, approvalId: null }) }), 'order-approval-3')
    expect(mockApprovalService.getApproval).not.toHaveBeenCalled()
  })

  test('accepts an approved 615.00 cart quoted at 620.00 including 5.00 delivery (#8818)', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectAccepted(makeFlaggedQuote(), 'order-approval-4')
  })

  test('refuses a total one minor unit over the approved amount plus the quoted delivery', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectRefusedWithApproval(makeFlaggedQuote({ grandTotalGrossAmount: '620.01' }))
  })

  test('refuses goods raised past the approved amount', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval({}, '614.00'))
    await expectRefusedWithApproval(makeFlaggedQuote())
  })

  test('refuses a delivery charge raised to 4000.00 after the approval (#9084)', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectRefusedWithApproval(makeFlaggedQuote({ grandTotalGrossAmount: '4615.00', totalsSnapshot: { shippingGrossAmount: 4000 } }))
  })

  test('accepts a delivery charge lowered after the approval (#9084)', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectAccepted(makeFlaggedQuote({ grandTotalGrossAmount: '615.00', totalsSnapshot: { shippingGrossAmount: 0 } }), 'order-approval-5')
  })

  test('accepts lowered goods with raised delivery while the total stays within the ceiling (#9084)', async () => {
    mockApprovalService.getApproval.mockResolvedValue(makeApproval())
    await expectAccepted(makeFlaggedQuote({ grandTotalGrossAmount: '620.00', totalsSnapshot: { shippingGrossAmount: 20 } }), 'order-approval-6')
  })
})

describe('quote acceptance seller notification isolation (#13975)', () => {
  const ACCEPTANCE_TOKEN = '00000000-0000-4000-8000-000000013975'
  const TENANT_ID = '00000000-0000-4000-8000-000000000000'
  const ORG_ID = '11111111-1111-4111-8111-111111111111'
  const SELLER_USER_ID = '33333333-3333-4333-8333-333333333333'
  const FORGED_USER_ID = '44444444-4444-4444-8444-444444444444'
  const CHANNEL_ID = '55555555-5555-4555-8555-555555555555'
  const originalAdminEmail = process.env.ADMIN_EMAIL

  beforeEach(async () => {
    jest.clearAllMocks()
    externalEmailBudgetAvailable = true
    externalEmailBudgetResolveError = null
    mockExternalEmailBudget.reserve.mockReset()
    mockExternalEmailBudget.reserve.mockResolvedValue(null)
    process.env.ADMIN_EMAIL = 'operator-admin@instance.test'
    mockEm.fork.mockReturnValue(mockEm)
    mockRateLimiterService.consume.mockResolvedValue({ allowed: true, remainingPoints: 9, msBeforeNext: 0 })
    mockRbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['sales.quotes.manage'],
      organizations: [ORG_ID],
    })
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    const { setRateLimiterResolver } = await import('@open-mercato/shared/lib/ratelimit/helpers')
    const { resolveOrganizationScopeForRequest } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValue(mockRateLimiterService)
    setRateLimiterResolver(() => mockRateLimiterService as never)
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    })
  })

  afterAll(() => {
    if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = originalAdminEmail
  })

  test('send records authenticated human sender UUID and strips spoofed sentByUserId for API keys', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const makeDraftQuote = () => ({
      id: '22222222-2222-4222-8222-222222222299',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-SEND',
      currencyCode: 'USD',
      grandTotalGrossAmount: '10',
      status: 'draft',
      statusEntryId: null,
      customerSnapshot: { customer: { primaryEmail: 'buyer@example.test' } },
      metadata: { sentByUserId: FORGED_USER_ID } as Record<string, unknown>,
      updatedAt: new Date(),
      validUntil: null,
      sentAt: null,
      acceptanceToken: null,
    })

    const humanQuote = makeDraftQuote()
    mockEm.findOne.mockImplementation(async (cls: unknown) => {
      if (cls === SalesQuote) return humanQuote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValueOnce({
      sub: SELLER_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      roles: ['admin'],
    })

    const humanRes = await sendQuote(makeRequest({ quoteId: humanQuote.id, validForDays: 14 }))
    expect(humanRes.status).toBe(200)
    expect(humanQuote.metadata).toEqual({
      sentByUserId: SELLER_USER_ID,
      recipients: { cc: [] },
    })

    const apiKeyQuote = makeDraftQuote()
    mockEm.findOne.mockImplementation(async (cls: unknown) => {
      if (cls === SalesQuote) return apiKeyQuote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-sent' }
      return null
    })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValueOnce({
      sub: SELLER_USER_ID,
      keyId: '66666666-6666-4666-8666-666666666666',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      isApiKey: true,
      roles: ['admin'],
    })

    const apiKeyRes = await sendQuote(makeRequest({ quoteId: apiKeyQuote.id, validForDays: 14 }))
    expect(apiKeyRes.status).toBe(200)
    expect(apiKeyQuote.metadata).toEqual({ recipients: { cc: [] } })
  })

  test('accept notifies the quote sender and never mails process.env.ADMIN_EMAIL', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222291',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-1',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      metadata: { sentByUserId: SELLER_USER_ID },
      channelId: null,
    }
    mockEm.findOne.mockImplementation(async (cls: unknown, where: Record<string, unknown>) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13975-1', orderNumber: 'SO-13975-1', deletedAt: null }
      if (cls === User && where?.id === SELLER_USER_ID && where?.tenantId === TENANT_ID) {
        return { id: SELLER_USER_ID, email: 'seller@tenant-a.test', organizationId: ORG_ID }
      }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13975-1' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'seller@tenant-a.test',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }))
    expect(sendEmail).not.toHaveBeenCalledWith(expect.objectContaining({
      to: 'operator-admin@instance.test',
    }))
  })

  test('accept falls back to the quote channel contactEmail and never mails ADMIN_EMAIL', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222292',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-2',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      metadata: null,
      channelId: CHANNEL_ID,
    }
    mockEm.findOne.mockImplementation(async (cls: unknown, where: Record<string, unknown>) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13975-2', orderNumber: 'SO-13975-2', deletedAt: null }
      if (cls === SalesChannel && where?.id === CHANNEL_ID && where?.tenantId === TENANT_ID) {
        return { id: CHANNEL_ID, contactEmail: 'channel-sales@tenant-a.test' }
      }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13975-2' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'channel-sales@tenant-a.test',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }))
  })

  test('accept sends no email when no tenant-scoped seller exists even if ADMIN_EMAIL is set', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222293',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-3',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      metadata: null,
      channelId: null,
    }
    mockEm.findOne.mockImplementation(async (cls: unknown) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13975-3', orderNumber: 'SO-13975-3', deletedAt: null }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13975-3' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test('accept skips emailing a sender whose sales permissions were revoked and never falls back to ADMIN_EMAIL', async () => {
    mockRbacService.loadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['dashboards.view'],
      organizations: [ORG_ID],
    })
    const quote = {
      id: '22222222-2222-4222-8222-222222222295',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-5',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      metadata: { sentByUserId: SELLER_USER_ID },
      channelId: null,
    }
    mockEm.findOne.mockImplementation(async (cls: unknown, where: Record<string, unknown>) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13975-5', orderNumber: 'SO-13975-5', deletedAt: null }
      if (cls === User && where?.id === SELLER_USER_ID) {
        return { id: SELLER_USER_ID, email: 'revoked@tenant-a.test', organizationId: ORG_ID }
      }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13975-5' } })

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)

    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  test('accept still returns 200 and reports telemetry error when seller email delivery fails', async () => {
    const quote = {
      id: '22222222-2222-4222-8222-222222222294',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteNumber: 'SQ-13975-4',
      status: 'sent',
      statusEntryId: null,
      validUntil: new Date(Date.now() + 60_000),
      updatedAt: new Date(),
      metadata: { sentByUserId: SELLER_USER_ID },
      channelId: null,
    }
    mockEm.findOne.mockImplementation(async (cls: unknown, where: Record<string, unknown>) => {
      if (cls === SalesQuote) return quote
      if (cls === Dictionary) return { id: 'dict-1' }
      if (cls === DictionaryEntry) return { id: 'entry-confirmed' }
      if (cls === SalesOrder) return { id: 'order-13975-4', orderNumber: 'SO-13975-4', deletedAt: null }
      if (cls === User && where?.id === SELLER_USER_ID) {
        return { id: SELLER_USER_ID, email: 'seller@tenant-a.test', organizationId: ORG_ID }
      }
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: 'order-13975-4' } })
    const { sendEmail } = await import('@open-mercato/shared/lib/email/send')
    const deliveryError = new Error('SMTP delivery failed')
    ;(sendEmail as jest.Mock).mockRejectedValueOnce(deliveryError)

    const res = await acceptQuote(makeAcceptRequest({ token: ACCEPTANCE_TOKEN }))
    expect(res.status).toBe(200)
    expect(mockReportError).toHaveBeenCalledWith(
      deliveryError,
      expect.objectContaining({
        module: 'sales',
        code: 'sales.quotes_accept_seller_email_failed',
        attributes: { quoteId: quote.id },
      }),
    )
  })
})
