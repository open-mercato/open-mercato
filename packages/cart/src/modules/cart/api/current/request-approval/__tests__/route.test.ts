/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST, metadata, openApi } from '../route'

const executeCommand = jest.fn()
const runAfterSuccess = jest.fn(async () => undefined)
const enforceLock = jest.fn()
const buildEnvelope = jest.fn(async () => ({ ok: true, cart: { id: 'cart-a' } }))
const routeContext = { tenantId: 'tenant-a', organizationId: 'org-a', storeId: 'store-a', customerUserId: 'user-a' }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: executeCommand }) }),
}))
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLock: (...args: unknown[]) => enforceLock(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess }),
}))
jest.mock('../../../../commands/approval', () => ({
  requestApprovalCommand: { id: 'cart.approval.request' },
}))
jest.mock('../../../../lib/currentCartRoute', () => ({
  ...jest.requireActual('../../../../lib/currentCartRoute'),
  readCartToken: () => 'cart-token',
  resolveRouteContextOrError: async () => ({ ok: true, routeContext }),
  buildCommandContext: jest.fn(() => ({ ctx: true })),
  resolveCurrentCart: async () => ({ cart: { id: 'cart-a', updatedAt: new Date('2026-12-22T00:00:00.000Z') }, priceChanges: [] }),
}))
jest.mock('../../../../lib/rateLimit', () => ({ enforceCartRateLimit: async () => null }))
jest.mock('../../../../lib/cartView', () => ({
  buildCartResponseEnvelope: (...args: unknown[]) => buildEnvelope(...(args as [])),
}))

function request(body: unknown = {}): Request {
  return new Request('https://shop.test/api/cart/current/request-approval', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'ignored-key' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  executeCommand.mockResolvedValue({ result: { approvalId: 'approval-1', created: true } })
})

describe('POST /api/cart/current/request-approval', () => {
  it('is public: the storefront binding and the cart token decide', () => {
    expect(metadata).toEqual({ POST: { requireAuth: false } })
  })

  it('runs cart.approval.request for the resolved basket and answers the cart envelope', async () => {
    const response = await POST(request())

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, cart: { id: 'cart-a' } })
    expect(enforceLock).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'cart-a' }))
    expect(executeCommand).toHaveBeenCalledWith('cart.approval.request', {
      input: { cartId: 'cart-a', tenantId: 'tenant-a', organizationId: 'org-a', routeContext },
      ctx: { ctx: true },
    })
    expect(runAfterSuccess).toHaveBeenCalledTimes(1)
    expect(buildEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({ cartId: 'cart-a', tenantId: 'tenant-a', organizationId: 'org-a', versionBumpReason: 'mutation' }),
    )
  })

  it('refuses any body field with 400 before the command', async () => {
    const response = await POST(request({ amountGross: '1.00' }))
    expect(response.status).toBe(400)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it.each([
    [409, 'approval_not_required'],
    [409, 'approval_requires_identified_buyer'],
    [409, 'approval_requires_company_buyer'],
    [409, 'cart_not_active'],
    [423, 'cart_locked'],
    [503, 'approval_service_unavailable'],
  ])('passes %s %s through, as documented', async (status, code) => {
    executeCommand.mockRejectedValue(new CrudHttpError(status, { error: `[internal] ${code}`, code }))

    const response = await POST(request())

    expect(response.status).toBe(status)
    await expect(response.json()).resolves.toMatchObject({ code })
    expect(runAfterSuccess).not.toHaveBeenCalled()
    const documented = openApi.methods.POST?.errors?.find((error) => error.status === status)?.description ?? ''
    expect(documented).toContain(code)
  })
})
