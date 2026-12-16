import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'

const mockAuth = jest.fn()
const mockScope = jest.fn()
const mockGuard = jest.fn()
const mockAfterSuccess = jest.fn()
const mockExecute = jest.fn()
const mockReportError = jest.fn()
const mockFindOne = jest.fn()
const em = { name: 'em' }

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return { execute: mockExecute }
      throw new Error(`[internal] unexpected ${name}`)
    },
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockScope(),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockGuard(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('../../../commands/postSalesInvoiceToLedger', () => ({
  POST_SALES_INVOICE_COMMAND_ID: 'sales_invoices_gl_posting.postSalesInvoiceToLedger',
  POSTING_RESOURCE_KIND: 'sales_invoices_gl_posting.posting',
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const INVOICE = '11111111-1111-4111-8111-111111111111'
const LINE = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'
const ENTRY = '55555555-5555-4555-8555-555555555555'
const POSTED_AT = '2026-11-30T10:00:00.000Z'

const body = { lineAccounts: [{ salesInvoiceLineId: LINE, accountId: ACCOUNT }] }

function postRequest(payload: unknown) {
  return new Request(`http://localhost/api/sales_invoices_gl_posting/postings/${INVOICE}/post`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

const params = (salesInvoiceId = INVOICE) => ({ params: Promise.resolve({ salesInvoiceId }) })

beforeEach(() => {
  jest.resetAllMocks()
  mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG })
  mockScope.mockResolvedValue({ selectedId: ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT })
  mockGuard.mockResolvedValue({ ok: true, runAfterSuccess: mockAfterSuccess })
  mockExecute.mockResolvedValue({
    result: { salesInvoiceId: INVOICE, journalEntryId: ENTRY, sequenceNumber: 1, contractorId: null, postedAt: POSTED_AT, operationDate: '2034-01-15' },
    logEntry: null,
  })
})

describe('POST /api/sales_invoices_gl_posting/postings/:salesInvoiceId/post', () => {
  it('dispatches the posting command with the path invoice id and the session scope', async () => {
    const { POST, metadata } = await import('../[salesInvoiceId]/post/route')
    expect(metadata.POST.requireFeatures).toEqual(['sales_invoices_gl_posting.invoices.post'])
    const response = await POST(postRequest(body), params())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ salesInvoiceId: INVOICE, journalEntryId: ENTRY, postedAt: POSTED_AT, operationDate: '2034-01-15' })

    const [commandId, options] = mockExecute.mock.calls[0]
    expect(commandId).toBe('sales_invoices_gl_posting.postSalesInvoiceToLedger')
    expect(options.input).toEqual({ ...body, salesInvoiceId: INVOICE })
    await POST(postRequest({ ...body, operationDate: '2034-01-15' }), params())
    expect(mockExecute.mock.calls[1][1].input).toEqual({ ...body, operationDate: '2034-01-15', salesInvoiceId: INVOICE })
    expect(options.ctx).toMatchObject({ selectedOrganizationId: ORG, organizationIds: [ORG] })
    expect(mockGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ resourceKind: 'sales_invoices_gl_posting.posting', resourceId: INVOICE, operation: 'update' }),
      }),
    )
    expect(mockAfterSuccess).toHaveBeenCalledTimes(2)
  })

  it('answers 400 for an invalid invoice id or body', async () => {
    const { POST } = await import('../[salesInvoiceId]/post/route')
    expect((await POST(postRequest(body), params('not-a-uuid'))).status).toBe(400)
    const invalidBody = await POST(postRequest({ lineAccounts: [{ salesInvoiceLineId: 'x', accountId: ACCOUNT }] }), params())
    expect(invalidBody.status).toBe(400)
    expect(await invalidBody.json()).toMatchObject({ error: 'The posting request is invalid.' })
    expect((await POST(postRequest({ ...body, operationDate: '2034-02-30' }), params())).status).toBe(400)
    expect((await POST(postRequest({ ...body, operationDate: '15.01.2034' }), params())).status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers a translated 400 INVALID_JSON for a body that is not JSON, before the guards and the command', async () => {
    const { POST } = await import('../[salesInvoiceId]/post/route')
    const response = await POST(
      new Request(`http://localhost/api/sales_invoices_gl_posting/postings/${INVOICE}/post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"lineAccounts":',
      }),
      params(),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'The request body is not valid JSON.', code: 'INVALID_JSON' })
    expect(mockGuard).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('reports an unexpected posting failure to telemetry under the posting code and answers a translated 500', async () => {
    const failure = new Error('connection reset')
    mockExecute.mockRejectedValueOnce(failure)
    const { POST } = await import('../[salesInvoiceId]/post/route')
    const response = await POST(postRequest(body), params())
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'sales_invoices_gl_posting',
      code: 'sales_invoices_gl_posting.posting_route_failed',
      attributes: { route: 'sales_invoices_gl_posting.postings.POST', errorName: 'Error' },
    })
  })

  it('answers 403 for an organization outside the filter and 401 without a tenant', async () => {
    const { POST } = await import('../[salesInvoiceId]/post/route')
    mockScope.mockResolvedValueOnce({ selectedId: OTHER_ORG, filterIds: [ORG], allowedIds: [ORG], tenantId: TENANT })
    expect((await POST(postRequest(body), params())).status).toBe(403)
    mockAuth.mockResolvedValueOnce(null)
    expect((await POST(postRequest(body), params())).status).toBe(401)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns a guard rejection without posting', async () => {
    mockGuard.mockResolvedValueOnce({ ok: false, response: new Response(JSON.stringify({ error: 'Locked' }), { status: 423 }) })
    const { POST } = await import('../[salesInvoiceId]/post/route')
    expect((await POST(postRequest(body), params())).status).toBe(423)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('passes command rejections through and maps a busy lock to 503', async () => {
    const { POST } = await import('../[salesInvoiceId]/post/route')
    mockExecute.mockRejectedValueOnce(new CrudHttpError(409, { error: 'posted', code: 'ALREADY_POSTED' }))
    const conflict = await POST(postRequest(body), params())
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toMatchObject({ code: 'ALREADY_POSTED' })
    mockExecute.mockRejectedValueOnce(new CrudHttpError(422, { error: 'The fiscal period covering this operation date is locked.' }))
    expect((await POST(postRequest(body), params())).status).toBe(422)
    mockExecute.mockRejectedValueOnce(new AdvisoryLockUnavailableError('deadline'))
    expect((await POST(postRequest(body), params())).status).toBe(503)
    expect(mockAfterSuccess).not.toHaveBeenCalled()
  })
})

describe('GET /api/sales_invoices_gl_posting/postings/:salesInvoiceId', () => {
  it('returns the posting record of the selected organization', async () => {
    mockFindOne.mockResolvedValue({ salesInvoiceId: INVOICE, journalEntryId: ENTRY, contractorId: null, postedAt: new Date(POSTED_AT) })
    const { GET } = await import('../[salesInvoiceId]/route')
    const response = await GET(new Request(`http://localhost/api/sales_invoices_gl_posting/postings/${INVOICE}`), params())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ salesInvoiceId: INVOICE, journalEntryId: ENTRY, contractorId: null, postedAt: POSTED_AT })
    expect(mockFindOne.mock.calls[0][2]).toEqual({ salesInvoiceId: INVOICE, tenantId: TENANT, organizationId: ORG })
  })

  it('answers 404 when the invoice is not posted', async () => {
    mockFindOne.mockResolvedValue(null)
    const { GET } = await import('../[salesInvoiceId]/route')
    const response = await GET(new Request(`http://localhost/api/sales_invoices_gl_posting/postings/${INVOICE}`), params())
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({ code: 'POSTING_NOT_FOUND' })
  })
})
