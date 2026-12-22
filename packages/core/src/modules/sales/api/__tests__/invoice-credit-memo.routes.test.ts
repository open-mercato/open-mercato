/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return { fork: jest.fn(() => ({ find: jest.fn(), findOne: jest.fn() })) }
      if (token === 'accessLogService') return null
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

describe('invoice and credit memo route modules', () => {
  it('invoice route exports GET, POST, PUT, DELETE, openApi', () => {
    const invoiceRoute = require('../../api/invoices/route')
    expect(invoiceRoute.GET).toBeDefined()
    expect(typeof invoiceRoute.GET).toBe('function')
    expect(invoiceRoute.POST).toBeDefined()
    expect(typeof invoiceRoute.POST).toBe('function')
    expect(invoiceRoute.PUT).toBeDefined()
    expect(typeof invoiceRoute.PUT).toBe('function')
    expect(invoiceRoute.DELETE).toBeDefined()
    expect(typeof invoiceRoute.DELETE).toBe('function')
    expect(invoiceRoute.openApi).toBeDefined()
    expect(invoiceRoute.metadata).toBeDefined()
  })

  it('credit memo route exports GET, POST, PUT, DELETE, openApi', () => {
    const creditMemoRoute = require('../../api/credit-memos/route')
    expect(creditMemoRoute.GET).toBeDefined()
    expect(typeof creditMemoRoute.GET).toBe('function')
    expect(creditMemoRoute.POST).toBeDefined()
    expect(typeof creditMemoRoute.POST).toBe('function')
    expect(creditMemoRoute.PUT).toBeDefined()
    expect(typeof creditMemoRoute.PUT).toBe('function')
    expect(creditMemoRoute.DELETE).toBeDefined()
    expect(typeof creditMemoRoute.DELETE).toBe('function')
    expect(creditMemoRoute.openApi).toBeDefined()
    expect(creditMemoRoute.metadata).toBeDefined()
  })

  it('invoice route reads with invoices.view (or legacy manage) and writes with invoices.manage', () => {
    const { metadata } = require('../../api/invoices/route')
    expect(metadata.GET.requireAuth).toBe(true)
    expect(metadata.GET.requireFeatures).toEqual(['sales.invoices.view'])
    expect(metadata.GET.legacyRequireFeatures).toEqual([['sales.invoices.manage']])
    expect(metadata.POST.requireFeatures).toContain('sales.invoices.manage')
    expect(metadata.PUT.requireFeatures).toContain('sales.invoices.manage')
    expect(metadata.DELETE.requireFeatures).toContain('sales.invoices.manage')
  })

  it('credit memo route reads with credit_memos.view (or legacy manage) and writes with credit_memos.manage', () => {
    const { metadata } = require('../../api/credit-memos/route')
    expect(metadata.GET.requireAuth).toBe(true)
    expect(metadata.GET.requireFeatures).toEqual(['sales.credit_memos.view'])
    expect(metadata.GET.legacyRequireFeatures).toEqual([['sales.credit_memos.manage']])
    expect(metadata.POST.requireFeatures).toContain('sales.credit_memos.manage')
    expect(metadata.PUT.requireFeatures).toContain('sales.credit_memos.manage')
    expect(metadata.DELETE.requireFeatures).toContain('sales.credit_memos.manage')
  })
})

describe('invoice and credit memo detail routes', () => {
  it('read one invoice with invoices.view, or the legacy manage feature', () => {
    const route = require('../../api/invoices/[id]/route')
    expect(route.metadata.GET).toEqual({
      requireAuth: true,
      requireFeatures: ['sales.invoices.view'],
      legacyRequireFeatures: [['sales.invoices.manage']],
    })
    expect(typeof route.GET).toBe('function')
    expect(route.openApi.methods.GET).toBeDefined()
  })

  it('read one credit memo with credit_memos.view, or the legacy manage feature', () => {
    const route = require('../../api/credit-memos/[id]/route')
    expect(route.metadata.GET).toEqual({
      requireAuth: true,
      requireFeatures: ['sales.credit_memos.view'],
      legacyRequireFeatures: [['sales.credit_memos.manage']],
    })
    expect(typeof route.GET).toBe('function')
    expect(route.openApi.methods.GET).toBeDefined()
  })
})
