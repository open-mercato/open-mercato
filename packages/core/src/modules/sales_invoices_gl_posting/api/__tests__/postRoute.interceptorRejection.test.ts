import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const SALES_INVOICE_ID = '33333333-3333-4333-8333-333333333333'

const execute = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, modifiedPayload: null, runAfterSuccess: async () => {} })),
}))

jest.mock('../../lib/routeContext', () => {
  const actual = jest.requireActual('../../lib/routeContext')
  return {
    ...actual,
    resolveScopedRouteContext: jest.fn(async () => ({
      container: { resolve: () => ({ execute }) },
      auth: { tenantId: TENANT_ID, orgId: ORGANIZATION_ID, sub: 'user-1' },
      scope: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      organizationScope: null,
      actorId: 'user-1',
      translate: (_key: string, fallback: string) => fallback,
    })),
  }
})

import { POST } from '../postings/[salesInvoiceId]/post/route'

function postRequest(): Promise<Response> {
  const req = new Request(`http://localhost/api/sales_invoices_gl_posting/postings/${SALES_INVOICE_ID}/post`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lineAccounts: [] }),
  })
  return POST(req, { params: Promise.resolve({ salesInvoiceId: SALES_INVOICE_ID }) })
}

describe('POST /api/sales_invoices_gl_posting/postings/:salesInvoiceId/post', () => {
  beforeEach(() => execute.mockReset())

  it('answers a command interceptor rejection with its own status and body', async () => {
    execute.mockRejectedValue(
      new CommandInterceptorError('Posting blocked', { status: 422, body: { error: 'Posting blocked', code: 'BLOCKED_BY_POLICY' } }),
    )
    const res = await postRequest()
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'Posting blocked', code: 'BLOCKED_BY_POLICY' })
  })

  it('keeps the generic 500 for an interceptor error that carries no status', async () => {
    execute.mockRejectedValue(new CommandInterceptorError('Interceptor crashed'))
    const res = await postRequest()
    expect(res.status).toBe(500)
  })
})
