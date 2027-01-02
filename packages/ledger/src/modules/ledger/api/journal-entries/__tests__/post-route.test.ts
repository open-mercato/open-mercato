/** @jest-environment node */

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '33333333-3333-4333-8333-333333333333'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const BASE_CURRENCY_ID = '55555555-5555-4555-8555-555555555555'
const CASH = '66666666-6666-4666-8666-666666666666'
const REVENUE = '77777777-7777-4777-8777-777777777777'
const ENTRY_ID = '88888888-8888-4888-8888-888888888888'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockExecute = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn()
const mockReportError = jest.fn()
const mockReadLiveBaseCurrencyIds = jest.fn()
const mockWithIdempotencyKey = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    if (token === 'em') return { fork: () => ({ execute: jest.fn() }) }
    return undefined
  }),
}

jest.mock('@open-mercato/core/modules/currencies/lib/baseCurrencyFence', () => ({
  readLiveBaseCurrencyIds: (...args: unknown[]) => mockReadLiveBaseCurrencyIds(...args),
}))

jest.mock('../../../lib/idempotencyHttp', () => ({
  withIdempotencyKey: (req: Request, options: { operation: string; handle: () => Promise<Response> }) =>
    mockWithIdempotencyKey(req, options),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string, params?: Record<string, unknown>) => {
      const text = fallback ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match)) : text
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((...args: unknown[]) => mockRunRouteMutationGuards(...args)),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
  return { createLogger: () => ({ ...logger, child: () => logger }) }
})

type RouteModule = typeof import('../route')
let route: RouteModule

beforeAll(async () => {
  route = await import('../route')
})

const validBody = () => ({
  operationDate: '2026-11-30',
  description: 'Manual entry',
  documentType: 'PK',
  documentNumber: 'PK/1',
  lines: [
    { accountId: CASH, debit: '100.00' },
    { accountId: REVENUE, credit: '100.00' },
  ],
})

const buildRequest = (body: unknown = validBody(), headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/ledger/journal-entries', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

const executedInput = () => mockExecute.mock.calls[0][1].input
const executedCtx = () => mockExecute.mock.calls[0][1].ctx

describe('POST /api/ledger/journal-entries — access control', () => {
  it('requires ledger.entries.post (and not only ledger.entries.view)', () => {
    expect(route.metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['ledger.entries.post'] })
    expect(route.metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['ledger.entries.view'] })
  })

  it('declares ledger.entries.post in acl.ts and grants it to admin and superadmin by default, not to employee', async () => {
    const { features } = await import('../../../acl')
    expect(features.map((feature) => feature.id)).toContain('ledger.entries.post')
    const { setup } = await import('../../../setup')
    const { hasFeature } = await import('@open-mercato/shared/security/features')
    expect(hasFeature(setup.defaultRoleFeatures?.admin, 'ledger.entries.post')).toBe(true)
    expect(setup.defaultRoleFeatures?.superadmin).toEqual(expect.arrayContaining(['ledger.entries.view', 'ledger.entries.post']))
    expect(setup.defaultRoleFeatures?.employee ?? []).not.toContain('ledger.entries.post')
  })

  it('documents the POST in openApi', () => {
    expect(route.openApi.methods?.POST).toBeDefined()
  })
})

describe('POST /api/ledger/journal-entries', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
    mockReadLiveBaseCurrencyIds.mockResolvedValue([BASE_CURRENCY_ID])
    mockExecute.mockResolvedValue({ result: { journalEntryId: ENTRY_ID, sequenceNumber: 7, lines: [] } })
    mockWithIdempotencyKey.mockImplementation((_req: Request, options: { handle: () => Promise<Response> }) =>
      options.handle(),
    )
  })

  it('posts through ledger.postJournalEntry and answers 201 with the entry id and number', async () => {
    const response = await route.POST(buildRequest())

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual({ journalEntryId: ENTRY_ID, sequenceNumber: 7 })
    expect(mockExecute).toHaveBeenCalledWith('ledger.postJournalEntry', expect.anything())
    expect(executedInput()).toEqual({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      operationDate: new Date('2026-11-30T00:00:00.000Z'),
      documentDate: null,
      documentType: 'PK',
      documentNumber: 'PK/1',
      description: 'Manual entry',
      type: 'NORMAL',
      currencyId: BASE_CURRENCY_ID,
      lines: [
        { accountId: CASH, debit: '100.00' },
        { accountId: REVENUE, credit: '100.00' },
      ],
    })
    expect(mockRunAfterSuccess).toHaveBeenCalledWith(ENTRY_ID)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('posts into the organization selected in the switcher, not the home organization', async () => {
    await route.POST(buildRequest())

    expect(executedInput().organizationId).toBe(ORG_ID)
    expect(executedCtx().selectedOrganizationId).toBe(ORG_ID)
    expect(mockReadLiveBaseCurrencyIds).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG_ID, tenantId: TENANT_ID })
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({ auth: expect.objectContaining({ organizationId: ORG_ID }) }),
    )
  })

  it('refuses "All organizations" with 422 and never falls back to the home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null })

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Select a single organization before posting a journal entry.' })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('refuses "All organizations" with 422 also when an Idempotency-Key is sent (before the key wrapper)', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null })

    const response = await route.POST(buildRequest(validBody(), { 'Idempotency-Key': '1.2026-11-30.AAAAAAAAAAAAAAAAAAAAAAAA' }))

    expect(response.status).toBe(422)
    expect(mockWithIdempotencyKey).not.toHaveBeenCalled()
  })

  it('refuses with 422 when the selected organization could not be honored', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      selectionRejected: true,
    })

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('refuses a selected organization outside the visible scope', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: ORG_ID, filterIds: [HOME_ORG_ID], allowedIds: null })

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 401 without a session subject or tenant', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    expect((await route.POST(buildRequest())).status).toBe(401)
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: null })
    expect((await route.POST(buildRequest())).status).toBe(401)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('posts in the base currency of the selected organization, looked up server-side', async () => {
    await route.POST(buildRequest())

    expect(executedInput().currencyId).toBe(BASE_CURRENCY_ID)
    expect(mockReadLiveBaseCurrencyIds).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG_ID, tenantId: TENANT_ID })
  })

  it('refuses a client-supplied currency, rate or type instead of posting in it', async () => {
    for (const extra of [{ currencyId: BASE_CURRENCY_ID }, { exchangeRate: '4.30' }, { type: 'CLOSING' }, { organizationId: HOME_ORG_ID }]) {
      const response = await route.POST(buildRequest({ ...validBody(), ...extra }))
      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.details[0].message).toBe(`These fields cannot be set on a manual journal entry: ${Object.keys(extra)[0]}.`)
    }
    const foreignLine = { ...validBody(), lines: [{ accountId: CASH, debit: '100.00', currencyId: BASE_CURRENCY_ID }, { accountId: REVENUE, credit: '100.00' }] }
    expect((await route.POST(buildRequest(foreignLine))).status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 422 when the organization has no base currency', async () => {
    mockReadLiveBaseCurrencyIds.mockResolvedValue([])

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'No base currency is configured for this organization, so a journal entry cannot be posted.',
    })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('refuses instead of picking one when the organization has two live base currencies', async () => {
    mockReadLiveBaseCurrencyIds.mockResolvedValue([BASE_CURRENCY_ID, HOME_ORG_ID])

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('answers 400 with translated, per-field details for an unbalanced entry', async () => {
    const response = await route.POST(
      buildRequest({ ...validBody(), lines: [{ accountId: CASH, debit: '100.00' }, { accountId: REVENUE, credit: '99.99' }] }),
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'The journal entry is not valid. Correct the marked fields.',
      details: [{ path: ['lines'], message: 'Journal entry is not balanced: total debits must equal total credits.' }],
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not JSON', async () => {
    const response = await route.POST(buildRequest('{not json'))
    expect(response.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('stops when a mutation guard blocks', async () => {
    mockRunRouteMutationGuards.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: 'blocked' }), { status: 423 }) })

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(423)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('revalidates a guard-rewritten payload through the same strict schema', async () => {
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, modifiedPayload: { currencyId: HOME_ORG_ID }, runAfterSuccess: mockRunAfterSuccess })
    expect((await route.POST(buildRequest())).status).toBe(400)

    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, modifiedPayload: { description: 'Rewritten' }, runAfterSuccess: mockRunAfterSuccess })
    expect((await route.POST(buildRequest())).status).toBe(201)
    expect(executedInput().description).toBe('Rewritten')
  })

  it('passes a command refusal (locked period, 422) through without reporting it', async () => {
    const { CrudHttpError } = jest.requireActual('@open-mercato/shared/lib/crud/errors') as typeof import('@open-mercato/shared/lib/crud/errors')
    mockExecute.mockRejectedValue(new CrudHttpError(422, { error: 'The fiscal period covering this operation date is locked.' }))

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'The fiscal period covering this operation date is locked.' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports an unexpected failure and answers 500 with a translated message', async () => {
    mockExecute.mockRejectedValue(new Error('[internal] boom'))

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'ledger.manual_journal_entry_failed' }))
  })
})

describe('POST /api/ledger/journal-entries — Idempotency-Key wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID })
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: null })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
    mockReadLiveBaseCurrencyIds.mockResolvedValue([BASE_CURRENCY_ID])
    mockExecute.mockResolvedValue({ result: { journalEntryId: ENTRY_ID, sequenceNumber: 7, lines: [] } })
  })

  it('runs under the ledger.journal_entries.post operation and hands the command the bound request', async () => {
    const { bindRequest, getIdempotencyBinding } = jest.requireActual('../../../lib/idempotency') as typeof import('../../../lib/idempotency')
    const binding = { tenantId: TENANT_ID, organizationId: ORG_ID, receiptId: 'r-1', attemptId: 'a-1', operation: 'ledger.journal_entries.post' as const }
    let boundRequest: Request | null = null
    mockWithIdempotencyKey.mockImplementation(async (req: Request, options: { handle: () => Promise<Response> }) => {
      boundRequest = bindRequest(req, binding)
      return options.handle()
    })

    const response = await route.POST(buildRequest(validBody(), { 'Idempotency-Key': '1.2026-11-30.AAAAAAAAAAAAAAAAAAAAAAAA' }))

    expect(response.status).toBe(201)
    expect(mockWithIdempotencyKey).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        operation: 'ledger.journal_entries.post',
        ctx: expect.objectContaining({ selectedOrganizationId: ORG_ID, organizationIds: [ORG_ID] }),
      }),
    )
    expect(boundRequest).not.toBeNull()
    expect(executedCtx().request).toBe(boundRequest)
    expect(getIdempotencyBinding(executedCtx().request)).toEqual(binding)
  })

  it('returns a replay from the key wrapper without posting again', async () => {
    mockWithIdempotencyKey.mockResolvedValue(
      new Response(JSON.stringify({ journalEntryId: ENTRY_ID, sequenceNumber: 7 }), { status: 201, headers: { 'Idempotency-Replayed': 'true' } }),
    )

    const response = await route.POST(buildRequest(validBody(), { 'Idempotency-Key': '1.2026-11-30.AAAAAAAAAAAAAAAAAAAAAAAA' }))

    expect(response.status).toBe(201)
    expect(response.headers.get('Idempotency-Replayed')).toBe('true')
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('surfaces a reclaimed reservation (503 from the in-transaction receipt) without reporting it', async () => {
    const { CrudHttpError } = jest.requireActual('@open-mercato/shared/lib/crud/errors') as typeof import('@open-mercato/shared/lib/crud/errors')
    mockWithIdempotencyKey.mockImplementation((_req: Request, options: { handle: () => Promise<Response> }) => options.handle())
    mockExecute.mockRejectedValue(new CrudHttpError(503, { error: 'idempotency_outcome_unknown', message: 'unknown' }))

    const response = await route.POST(buildRequest())

    expect(response.status).toBe(503)
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
