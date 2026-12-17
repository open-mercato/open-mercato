type FakeRow = Record<string, unknown>

let seededCarts: FakeRow[] = []

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value)
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
  seededCarts.find((row) => matchesWhere(row, where)) ?? null,
)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: jest.fn(async () => []),
}))

import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CartServiceImpl } from '../cartService'
import type { CartServiceContainer } from '../cartService'

const TENANT_ID = 'tenant-service-1'
const ORG_ID = 'org-service-1'
const CART_ID = 'cart-service-1'

function makeCart(overrides: FakeRow = {}): FakeRow {
  return {
    id: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    kind: 'basket',
    channel: 'storefront',
    storeId: 'store-1',
    status: 'active',
    ...overrides,
  }
}

function makeStoreContext() {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    store: { id: 'store-1' },
    channel: { salesChannelId: 'sales-channel-1' },
    digest: 'digest-1',
    currencyCode: 'USD',
    effectiveLocale: 'en-US',
    buyer: {
      assortmentScope: null,
      customerId: null,
      customerIds: [],
      customerGroupIds: [],
      customerUserId: null,
      taxMode: 'gross',
      priceKindId: null,
    },
  }
}

type ServiceSetup = {
  storeContextService?: unknown
  em?: unknown
}

function makeService(setup: ServiceSetup = {}) {
  const em = setup.em ?? { fork: jest.fn() }
  if (!setup.em) (em as { fork: jest.Mock }).fork.mockReturnValue(em)
  const commandBus = { execute: jest.fn(async () => ({ result: { cart: { id: CART_ID }, priceChanges: [], extended: false } })) }
  const container: CartServiceContainer = {
    resolve: <T,>(name: string): T => {
      if (name === 'commandBus') return commandBus as T
      if (name === 'em') return em as T
      if (name === 'storeContextService' && setup.storeContextService) return setup.storeContextService as T
      throw new Error(`[internal] not registered: ${name}`)
    },
  }
  return { service: new CartServiceImpl(container), commandBus, em }
}

function lockInput(overrides: Record<string, unknown> = {}) {
  return {
    cartId: CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    checkoutSessionId: 'checkout-session-1',
    ...overrides,
  }
}

function dispatchedInput(commandBus: { execute: jest.Mock }): Record<string, unknown> {
  const [, options] = commandBus.execute.mock.calls[0] as [string, { input: Record<string, unknown> }]
  return options.input
}

beforeEach(() => {
  jest.clearAllMocks()
  seededCarts = [makeCart()]
})

describe('lock — request-based routeContext resolution (C2, I7)', () => {
  it('resolves a fresh context from the request for a storefront cart and forwards it without the request', async () => {
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    const request = new Request('https://shop.example.com/checkout')

    await service.lock(lockInput({ request }))

    expect(storeContextService.resolve).toHaveBeenCalledWith(request, { fresh: true })
    const input = dispatchedInput(commandBus)
    expect(input).not.toHaveProperty('request')
    expect(input.routeContext).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID, storeId: 'store-1', channel: 'storefront' })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: CART_ID, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'basket' },
      {},
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it.each(['pay_link', 'api', 'pos', 'agent'])('never resolves a context from a request for a %s cart', async (channel) => {
    seededCarts = [makeCart({ channel, storeId: null })]
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })

    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))

    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })

  it('leaves the context unset when ecommerce is not registered', async () => {
    const { service, commandBus } = makeService()
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })

  it('maps a storefront refusal to its own status and code and dispatches nothing', async () => {
    const storeContextService = {
      resolve: jest.fn(async () => {
        throw new StorefrontResolutionError(403, 'store_out_of_scope')
      }),
    }
    const { service, commandBus } = makeService({ storeContextService })

    let captured: unknown
    try {
      await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    } catch (error) {
      captured = error
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(403)
    expect((captured as { body: Record<string, unknown> }).body).toMatchObject({ code: 'store_out_of_scope' })
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('rethrows any other error', async () => {
    const failure = new Error('database unavailable')
    const storeContextService = { resolve: jest.fn(async () => { throw failure }) }
    const { service, commandBus } = makeService({ storeContextService })
    await expect(service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))).rejects.toBe(failure)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('keeps a context the caller already resolved and reads nothing', async () => {
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    const routeContext = { tenantId: TENANT_ID, organizationId: ORG_ID, storeId: 'store-1' }

    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout'), routeContext }))

    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBe(routeContext)
  })

  it('dispatches without a context for an unknown cart, so the command answers the uniform 404', async () => {
    seededCarts = []
    const storeContextService = { resolve: jest.fn(async () => makeStoreContext()) }
    const { service, commandBus } = makeService({ storeContextService })
    await service.lock(lockInput({ request: new Request('https://shop.example.com/checkout') }))
    expect(storeContextService.resolve).not.toHaveBeenCalled()
    expect(dispatchedInput(commandBus).routeContext).toBeUndefined()
  })
})
