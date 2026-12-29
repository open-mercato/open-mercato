/** @jest-environment node */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST as applyPromotion, openApi as applyOpenApi } from '../../api/current/promotions/route'
import { DELETE as removePromotion, openApi as removeOpenApi } from '../../api/current/promotions/[id]/route'
import { CartLineMutationLockTimeoutError } from '../lineMutationLock'

const executeCommand = jest.fn()
const runAfterSuccess = jest.fn(async () => undefined)
const attemptSucceeded = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: executeCommand }) }),
}))
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({ enforceCommandOptimisticLock: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => ({ ok: true, runAfterSuccess }),
}))
jest.mock('../../commands/promotions', () => ({
  applyPromotionCommand: { id: 'cart.promotions.apply' },
  removePromotionCommand: { id: 'cart.promotions.remove' },
}))
jest.mock('../currentCartRoute', () => ({
  ...jest.requireActual('../currentCartRoute'),
  readCartToken: () => 'cart-token',
  resolveRouteContextOrError: async () => ({ ok: true, routeContext: { tenantId: 'tenant-a', organizationId: 'org-a', storeId: 'store-a' } }),
  buildCommandContext: jest.fn(),
  resolveCurrentCart: async () => ({ cart: { id: 'cart-a', updatedAt: new Date('2026-12-11T00:00:00.000Z') }, priceChanges: [] }),
}))
jest.mock('../rateLimit', () => ({ enforceCartRateLimit: async () => null }))
jest.mock('../promotionRateLimit', () => ({
  reserveCartPromotionAttempt: async () => ({ ok: true, succeeded: attemptSucceeded }),
}))
jest.mock('../cartView', () => ({ buildCartResponseEnvelope: async () => ({ ok: true }) }))

const promotionId = 'f47ac10b-58cc-4372-a567-0e02b2c3d481'
const promotionRoutes = [
  [
    'apply',
    'cart.promotions.apply',
    'POST',
    () => applyPromotion(new Request('https://shop.test/api/cart/current/promotions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codeString: 'SAVE10' }),
    })),
    applyOpenApi,
  ],
  [
    'removal',
    'cart.promotions.remove',
    'DELETE',
    () => removePromotion(new Request(`https://shop.test/api/cart/current/promotions/${promotionId}`, { method: 'DELETE' }), { params: { id: promotionId } }),
    removeOpenApi,
  ],
] as const

beforeEach(() => {
  jest.clearAllMocks()
})

it.each(promotionRoutes)('promotion %s answers the documented 503 cart_busy with Retry-After when the cart lock stays busy', async (_name, commandId, method, call, openApi) => {
  executeCommand.mockRejectedValue(new CartLineMutationLockTimeoutError())

  const response = await call()

  expect(response.status).toBe(503)
  expect(response.headers.get('Retry-After')).toBe('1')
  await expect(response.json()).resolves.toEqual({ error: 'Cart is busy. Please try again.', code: 'cart_busy' })
  expect(executeCommand).toHaveBeenCalledWith(commandId, expect.anything())
  expect(runAfterSuccess).not.toHaveBeenCalled()
  expect(attemptSucceeded).not.toHaveBeenCalled()
  expect(openApi.methods[method]?.errors?.find((error) => error.status === 503)?.description).toContain('cart_busy')
})

it.each(promotionRoutes)('promotion %s passes the in-lock 409 cart_not_active through, as documented', async (_name, _commandId, method, call, openApi) => {
  executeCommand.mockRejectedValue(new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: 'locked' }))

  const response = await call()

  expect(response.status).toBe(409)
  await expect(response.json()).resolves.toMatchObject({ code: 'cart_not_active', status: 'locked' })
  expect(runAfterSuccess).not.toHaveBeenCalled()
  expect(openApi.methods[method]?.errors?.find((error) => error.status === 409)?.description).toContain('cart_not_active')
})
