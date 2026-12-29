import vm from 'node:vm'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const mockWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/logger')
  return {
    ...actual,
    createLogger: (namespace: string, options?: unknown) => ({
      ...actual.createLogger(namespace, options),
      warn: (...args: unknown[]) => mockWarn(...args),
    }),
  }
})

import { CartServiceImpl } from '../cartService'
import { warnMissingSessionBinding } from '../sessionBinding'

type ServiceCall = (service: CartServiceImpl, input: Record<string, unknown>) => Promise<unknown>

function callerIn(moduleId: string): ServiceCall {
  return vm.runInThisContext('(service, input) => service.unlock(input)', {
    filename: `/repo/packages/${moduleId}/src/modules/${moduleId}/lib/caller.ts`,
  }) as ServiceCall
}

function makeService(): CartServiceImpl {
  const commandBus = {
    execute: jest.fn(async (commandId: string, options: { input: { cartId: string }; ctx: CommandRuntimeContext }) => {
      await new Promise((resolve) => setImmediate(resolve))
      warnMissingSessionBinding(commandId, options.input.cartId, options.ctx)
      return { result: { cart: null } }
    }),
  }
  const services: Record<string, unknown> = { commandBus }
  return new CartServiceImpl({ resolve: <T,>(name: string) => services[name] as T })
}

describe('cartService session binding caller (D-R5-CA13)', () => {
  it('attributes an omitted checkoutSessionId to the calling module once per caller and process', async () => {
    const service = makeService()
    const input = { cartId: 'cart-1', tenantId: 'tenant-1', organizationId: 'org-1' }

    await callerIn('checkout')(service, input)
    await callerIn('checkout')(service, input)
    await callerIn('sales')(service, input)

    const callers = mockWarn.mock.calls
      .filter(([message]) => message === 'cart.session_binding.missing')
      .map(([, meta]) => (meta as { callerModule: string }).callerModule)
    expect(callers).toEqual(['checkout', 'sales'])
  })

  it('records nothing when the call passes checkoutSessionId', async () => {
    mockWarn.mockClear()
    const service = makeService()
    await callerIn('pos')(service, { cartId: 'cart-2', tenantId: 'tenant-1', organizationId: 'org-1', checkoutSessionId: 'session-1' })
    const callers = mockWarn.mock.calls.map(([, meta]) => (meta as { callerModule: string }).callerModule)
    expect(callers).not.toContain('pos')
  })
})
