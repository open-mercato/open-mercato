import { getIdempotencyBinding } from '../../lib/idempotency'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST } from '../accounts/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const mockExecute = jest.fn()
const mockCommand = jest.fn()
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
  getAuthFromRequest: async () => ({ sub: 'user', tenantId, orgId: organizationId }),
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
