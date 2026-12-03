/** @jest-environment node */

const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const ORDER_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_USER_ID = '66666666-6666-4666-8666-666666666666'

const mockExecute = jest.fn(async () => ({ result: { orderId: ORDER_ID }, logEntry: null }))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'commandBus' ? { execute: mockExecute } : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: 'staff-user',
    tenantId: '11111111-1111-4111-8111-111111111111',
    orgId: '22222222-2222-4222-8222-222222222222',
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: ['22222222-2222-4222-8222-222222222222'],
    allowedIds: ['22222222-2222-4222-8222-222222222222'],
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: jest.fn(() => '22222222-2222-4222-8222-222222222222'),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))

import { POST as convertQuote } from '@open-mercato/core/modules/sales/api/quotes/convert/route'

function convertRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/sales/quotes/convert', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('POST /api/sales/quotes/convert', () => {
  test('drops a staff-supplied acceptance block before running the convert command', async () => {
    const response = await convertQuote(
      convertRequest({
        quoteId: QUOTE_ID,
        acceptance: { via: 'portal', customerUserId: CUSTOMER_USER_ID },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ orderId: ORDER_ID })
    expect(mockExecute).toHaveBeenCalledTimes(1)
    const [commandId, options] = mockExecute.mock.calls[0] as unknown as [
      string,
      { input: Record<string, unknown> },
    ]
    expect(commandId).toBe('sales.quotes.convert_to_order')
    expect(options.input).toEqual({ quoteId: QUOTE_ID })
    expect(options.input).not.toHaveProperty('acceptance')
  })

  test('forwards the supported convert fields unchanged', async () => {
    await convertQuote(convertRequest({ quoteId: QUOTE_ID, orderNumber: 'SO-1001' }))

    const [, options] = mockExecute.mock.calls[0] as unknown as [string, { input: Record<string, unknown> }]
    expect(options.input).toEqual({ quoteId: QUOTE_ID, orderNumber: 'SO-1001' })
  })
})
