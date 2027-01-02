import { getIdempotencyBinding } from '../../lib/idempotency'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST } from '../accounts/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const mockExecute = jest.fn()
const mockCommand = jest.fn()
const mockGetAuthFromRequest = jest.fn()
const mockTransaction = { execute: mockExecute }
const mockEm = {
  ...mockTransaction,
  fork: () => ({
    transactional: (run: (em: typeof mockTransaction) => Promise<unknown>) => run(mockTransaction),
  }),
}
const mockContainer = {
  registrations: {},
  resolve(key: string) {
    if (key === 'em') return mockEm
    if (key === 'commandBus') return { execute: mockCommand }
    return undefined
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((...args: unknown[]) => mockGetAuthFromRequest(...args)),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId, tenantId, filterIds: [organizationId], allowedIds: [organizationId],
  })),
  isSelectionRejectedByFeatureScope: () => false,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAuthFromRequest.mockResolvedValue({ sub: 'user', tenantId, orgId: organizationId })
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
    selectedId: organizationId, tenantId, filterIds: [organizationId], allowedIds: [organizationId],
  })
})

it.each([false, true])('shares the CRUD container and reads only the scope state for a keyless create (required=%s)', async (required) => {
  jest.clearAllMocks()
  mockExecute.mockResolvedValue([{ idempotency_key_required: required }])
  mockCommand.mockResolvedValue({ result: { ledgerAccountId: 'created' }, logEntry: null })
  const request = new Request('http://localhost/api/ledger/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ number: '101' }),
  })

  const response = await POST(request)

  expect(createRequestContainer).toHaveBeenCalledTimes(1)
  expect(resolveOrganizationScopeForRequest).toHaveBeenCalledTimes(1)
  expect(resolveOrganizationScopeForRequest).toHaveBeenCalledWith(expect.objectContaining({ container: mockContainer, request }))
  expect(mockExecute).toHaveBeenCalledTimes(1)
  expect(mockExecute).toHaveBeenCalledWith(expect.stringContaining('from ledger_scope_states'), [tenantId, organizationId])
  if (required) {
    expect(response.status).toBe(428)
    expect(request.bodyUsed).toBe(false)
    expect(mockCommand).not.toHaveBeenCalled()
  } else {
    expect(response.status).toBe(201)
    expect(mockCommand).toHaveBeenCalledTimes(1)
    const { ctx } = mockCommand.mock.calls[0][1]
    expect(ctx.container).toBe(mockContainer)
    expect(ctx.request).toBe(request)
  }
})

it('binds a keyed reservation to the original request passed to the command', async () => {
  jest.clearAllMocks()
  mockExecute
    .mockResolvedValueOnce([{ idempotency_epoch: '1', idempotency_key_required: true }])
    .mockResolvedValueOnce([{ today: '2026-12-16' }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'receipt' }])
    .mockResolvedValueOnce([{ status: 'completed' }])
  mockCommand.mockResolvedValue({ result: { ledgerAccountId: 'created' }, logEntry: null })
  const request = new Request('http://localhost/api/ledger/accounts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': '1.2026-12-16.AbCdEfGhIjKlMnOpQrStUv' },
    body: JSON.stringify({ number: '101' }),
  })

  const response = await POST(request)

  expect(response.status).toBe(201)
  expect(createRequestContainer).toHaveBeenCalledTimes(1)
  expect(resolveOrganizationScopeForRequest).toHaveBeenCalledTimes(1)
  expect(mockCommand).toHaveBeenCalledTimes(1)
  const { ctx, input } = mockCommand.mock.calls[0][1]
  expect(ctx.container).toBe(mockContainer)
  expect(ctx.request).toBe(request)
  expect(input.number).toBe('101')
  expect(getIdempotencyBinding(ctx.request)).toMatchObject({ receiptId: 'receipt', tenantId, organizationId })
})

it('resolves superadmin no-cookie create with a single auth lookup for 428, keyed 201, and explicit __all__ 400', async () => {
  mockGetAuthFromRequest.mockResolvedValue({
    sub: 'superadmin-1',
    tenantId,
    orgId: organizationId,
    isSuperAdmin: true,
    roles: ['superadmin'],
  })
  jest.mocked(resolveOrganizationScopeForRequest).mockImplementation(async (args) => {
    if (args.selectedId === organizationId) {
      return { selectedId: organizationId, tenantId, filterIds: [organizationId], allowedIds: null }
    }
    return { selectedId: null, tenantId, filterIds: null, allowedIds: null }
  })

  // 1. Keyless request with idempotency_key_required=true -> 428 without re-resolving auth
  mockExecute.mockResolvedValueOnce([{ idempotency_key_required: true }])
  const keylessRes = await POST(
    new Request('http://localhost/api/ledger/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ number: '101' }),
    }),
  )
  expect(keylessRes.status).toBe(428)
  expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
  expect(createRequestContainer).toHaveBeenCalledTimes(1)
  expect(mockExecute).toHaveBeenCalledTimes(1)
  expect(mockCommand).not.toHaveBeenCalled()

  // 2. Keyed request succeeds with a single auth lookup
  jest.clearAllMocks()
  mockExecute
    .mockResolvedValueOnce([{ idempotency_epoch: '1', idempotency_key_required: true }])
    .mockResolvedValueOnce([{ today: '2026-12-16' }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'receipt-super' }])
    .mockResolvedValueOnce([{ status: 'completed' }])
  mockCommand.mockResolvedValue({ result: { ledgerAccountId: 'created-super' }, logEntry: null })
  const keyedRes = await POST(
    new Request('http://localhost/api/ledger/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': '1.2026-12-16.AbCdEfGhIjKlMnOpQrStUv' },
      body: JSON.stringify({ number: '102' }),
    }),
  )
  expect(keyedRes.status).toBe(201)
  expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
  expect(createRequestContainer).toHaveBeenCalledTimes(1)
  expect(mockCommand).toHaveBeenCalledTimes(1)
  expect(mockCommand.mock.calls[0][1].input).toMatchObject({ number: '102', tenantId, organizationId })

  // 3. Explicit All organizations cookie is refused with 400 organization_scope_required
  jest.clearAllMocks()
  const allOrgsRes = await POST(
    new Request('http://localhost/api/ledger/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
      body: JSON.stringify({ number: '103' }),
    }),
  )
  expect(allOrgsRes.status).toBe(400)
  await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
  expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
  expect(mockExecute).not.toHaveBeenCalled()
  expect(mockCommand).not.toHaveBeenCalled()
})
