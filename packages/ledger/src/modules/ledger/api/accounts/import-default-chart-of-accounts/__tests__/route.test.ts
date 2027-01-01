/** @jest-environment node */

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '33333333-3333-4333-8333-333333333333'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockExecute = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn()
const mockReportError = jest.fn()
const mockDatabase = jest.fn()
const mockEm = {
  execute: mockDatabase,
  fork: () => ({ transactional: (run: (em: { execute: typeof mockDatabase }) => Promise<unknown>) => run({ execute: mockDatabase }) }),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    if (token === 'em') return mockEm
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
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
let postHandler: RouteModule['POST']

beforeAll(async () => {
  postHandler = (await import('../route')).POST
})

const buildRequest = () =>
  new Request('http://localhost/api/ledger/accounts/import-default-chart-of-accounts', { method: 'POST' })

describe('ledger accounts/import-default-chart-of-accounts route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockDatabase.mockReset().mockResolvedValue([{ idempotency_key_required: false }])
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      features: ['ledger.accounts.manage'],
    })
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
    mockExecute.mockResolvedValue({ result: { createdAccountTypeIds: ['t1', 't2'], createdAccountIds: ['a1'] } })
  })

  it('imports into the selected organization and returns the row counts', async () => {
    const response = await postHandler(buildRequest())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, createdAccountTypeCount: 2, createdAccountCount: 1 })
    expect(mockExecute).toHaveBeenCalledWith(
      'ledger.importDefaultChartOfAccounts',
      expect.objectContaining({
        input: { organizationId: ORG_ID, tenantId: TENANT_ID },
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ orgId: ORG_ID, tenantId: TENANT_ID }),
          selectedOrganizationId: ORG_ID,
          organizationIds: [ORG_ID],
        }),
      }),
    )
    expect(mockRunAfterSuccess).toHaveBeenCalledTimes(1)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('refuses a keyless import after the organization requires keys', async () => {
    mockDatabase.mockResolvedValue([{ idempotency_key_required: true }])
    expect((await postHandler(buildRequest())).status).toBe(428)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('replays a completed import after a lost response without dispatching a second command', async () => {
    const { canonicalRequestDigest } = await import('../../../../lib/idempotency')
    const body = { ok: true, createdAccountTypeCount: 2, createdAccountCount: 1 }
    const receipt = {
      request_digest: canonicalRequestDigest('ledger.accounts.import_default_chart', {}),
      status: 'completed', response_status: 200, response_body: body, reserved_at: new Date(),
    }
    const state = [{ idempotency_epoch: '3', idempotency_key_required: true }]
    const day = [{ today: '2026-11-30' }]
    mockDatabase
      .mockResolvedValueOnce(state).mockResolvedValueOnce(day).mockResolvedValueOnce([])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'receipt' }]).mockResolvedValueOnce([receipt])
      .mockResolvedValueOnce(state).mockResolvedValueOnce(day).mockResolvedValueOnce([])
      .mockResolvedValueOnce([receipt]).mockResolvedValueOnce([{ db_now: new Date() }])
    const send = () => {
      const request = buildRequest()
      request.headers.set('Idempotency-Key', '3.2026-11-30.AbCdEfGhIjKlMnOpQrStUv')
      return postHandler(request)
    }
    const first = await send()
    const retry = await send()
    expect(first.status).toBe(200)
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Idempotency-Replayed')).toBe('true')
    await expect(retry.json()).resolves.toEqual(await first.json())
    expect(mockExecute).toHaveBeenCalledTimes(1)
    expect(mockRunAfterSuccess).toHaveBeenCalledTimes(1)
  })

  it('refuses with 422 when no single organization is selected ("All organizations"), never falling back to the home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: TENANT_ID, selectedId: null, filterIds: null, allowedIds: null })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Select a single organization before importing the default chart of accounts.',
      code: 'organization_scope_required',
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
  })

  it('refuses with 422 when the selected organization could not be honored', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      selectionRejected: true,
    })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Your selected organization is no longer available. Select an organization and try again.',
      code: 'organization_selection_invalid',
    })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope is explicitly empty', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(403)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('passes a command refusal (409) through without reporting it as an error', async () => {
    const { conflict } = jest.requireActual('@open-mercato/shared/lib/crud/errors') as typeof import('@open-mercato/shared/lib/crud/errors')
    mockExecute.mockRejectedValue(conflict('The chart of accounts already has 1 account type(s)'))

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(409)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports an unexpected error and answers 500 with a translated message', async () => {
    const failure = new Error('[internal] boom')
    mockExecute.mockRejectedValue(failure)

    const response = await postHandler(buildRequest())

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' })
    expect(mockReportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'ledger', code: 'ledger.chart_of_accounts_import_failed' }),
    )
  })
})
