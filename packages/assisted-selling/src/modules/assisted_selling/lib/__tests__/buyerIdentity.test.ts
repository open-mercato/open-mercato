/** @jest-environment node */
const mockGetCustomerAuthFromRequest = jest.fn()
const mockReportError = jest.fn()
const mockModuleState = { registry: false, enabled: true }

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockModuleState.registry,
  isModuleEnabled: () => mockModuleState.enabled,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => `t:${key}:${fallback ?? ''}` })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { z } from 'zod'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  mapAssistedSellingBuyerRouteError,
  readAssistedSellingCartToken,
  resolveIdentifiedBuyerBasket,
  resolveTrustedStorefrontScope,
  threadNotFoundResponse,
  unknownCartResponse,
} from '../buyerIdentity'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const STORE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_STORE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_USER_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_CUSTOMER_USER_ID = '77777777-7777-4777-8777-777777777777'
const TOKEN = 'guest-token'

const HOST_SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID, store: { id: STORE_ID } }

const GUEST_BASKET = {
  id: CART_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  status: 'active',
  customerId: null,
  customerUserId: null,
}
const IDENTIFIED_BASKET = { ...GUEST_BASKET, customerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', customerUserId: CUSTOMER_USER_ID }

function storefrontResolutionError(): Error {
  return Object.assign(new Error('[internal] storefront store resolution failed: store_not_found'), {
    [Symbol.for('@open-mercato/ecommerce/StorefrontResolutionError')]: true,
  })
}

function unregistered(name: string): Error {
  return Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
}

function makeContainer(services: Record<string, unknown>): AppContainer {
  return {
    resolve: (name: string) => {
      if (!(name in services)) throw unregistered(name)
      return services[name]
    },
  } as unknown as AppContainer
}

function makeServices(options: {
  basket?: unknown
  resolveStore?: jest.Mock
  cartService?: unknown
  omitStoreContext?: boolean
} = {}) {
  const resolveBasketByToken = jest.fn(async () => ('basket' in options ? options.basket : GUEST_BASKET))
  const services: Record<string, unknown> = {
    cartService: 'cartService' in options ? options.cartService : { resolveBasketByToken },
  }
  if (!options.omitStoreContext) {
    services.storeContextService = { resolve: options.resolveStore ?? jest.fn(async () => HOST_SCOPE) }
  }
  return { services, resolveBasketByToken }
}

function makeRequest(headers: Record<string, string> = {}) {
  return new Request('https://shop.example/api/assisted_selling/storefront/thread', { headers })
}

beforeEach(() => {
  mockGetCustomerAuthFromRequest.mockReset()
  mockReportError.mockReset()
  mockModuleState.registry = false
  mockModuleState.enabled = true
})

describe('readAssistedSellingCartToken (S8)', () => {
  it('reads and trims the X-Cart-Token header', () => {
    expect(readAssistedSellingCartToken(makeRequest({ 'X-Cart-Token': '  abc  ' }))).toBe('abc')
  })

  it('ignores a cookie of the same name and a blank header', () => {
    expect(readAssistedSellingCartToken(makeRequest({ cookie: 'X-Cart-Token=abc' }))).toBeNull()
    expect(readAssistedSellingCartToken(makeRequest({ 'X-Cart-Token': '   ' }))).toBeNull()
  })
})

describe('resolveTrustedStorefrontScope', () => {
  it('derives tenant, organization and store from the host', async () => {
    const { services } = makeServices()
    await expect(resolveTrustedStorefrontScope(makeContainer(services), makeRequest())).resolves.toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      storeId: STORE_ID,
    })
  })

  it('answers null when ecommerce is absent', async () => {
    const { services } = makeServices({ omitStoreContext: true })
    await expect(resolveTrustedStorefrontScope(makeContainer(services), makeRequest())).resolves.toBeNull()
  })

  it('answers null for a StorefrontResolutionError recognised by its marker', async () => {
    const { services } = makeServices({ resolveStore: jest.fn(async () => { throw storefrontResolutionError() }) })
    await expect(resolveTrustedStorefrontScope(makeContainer(services), makeRequest())).resolves.toBeNull()
  })

  it.each([
    ['tenant', { ...HOST_SCOPE, tenantId: '' }],
    ['organization', { ...HOST_SCOPE, organizationId: null }],
    ['store', { ...HOST_SCOPE, store: null }],
  ])('answers null for a context without a %s', async (_label, context) => {
    const { services } = makeServices({ resolveStore: jest.fn(async () => context) })
    await expect(resolveTrustedStorefrontScope(makeContainer(services), makeRequest())).resolves.toBeNull()
  })

  it('propagates any other failure', async () => {
    const failure = new Error('[internal] database down')
    const { services } = makeServices({ resolveStore: jest.fn(async () => { throw failure }) })
    await expect(resolveTrustedStorefrontScope(makeContainer(services), makeRequest())).rejects.toBe(failure)
  })
})

describe('resolveIdentifiedBuyerBasket (§6.2, D-R5-13, D-R5-21)', () => {
  it('resolves a guest basket by the token alone, within the host scope', async () => {
    const { services, resolveBasketByToken } = makeServices()

    const basket = await resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)

    expect(basket).toEqual(GUEST_BASKET)
    expect(resolveBasketByToken).toHaveBeenCalledWith({ token: TOKEN, tenantId: TENANT_ID, organizationId: ORG_ID, storeId: STORE_ID })
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('answers null for an unknown token', async () => {
    const { services } = makeServices({ basket: null })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it('answers null when cartService has no resolveBasketByToken', async () => {
    const { services } = makeServices({ cartService: {} })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it('answers null when cartService is not registered', async () => {
    const services = { storeContextService: { resolve: jest.fn(async () => HOST_SCOPE) } }
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it('answers null without reading the basket when the host does not resolve', async () => {
    const { services, resolveBasketByToken } = makeServices({ omitStoreContext: true })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
    expect(resolveBasketByToken).not.toHaveBeenCalled()
  })

  it.each([
    ['another tenant', { ...GUEST_BASKET, tenantId: OTHER_TENANT_ID }],
    ['another organization', { ...GUEST_BASKET, organizationId: OTHER_TENANT_ID }],
    ['another store', { ...GUEST_BASKET, storeId: OTHER_STORE_ID }],
    ['no store', { ...GUEST_BASKET, storeId: null }],
  ])('lets the host scope win over a basket of %s', async (_label, basket) => {
    const { services } = makeServices({ basket })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it('answers null for an identified basket without a customer session', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const { services } = makeServices({ basket: IDENTIFIED_BASKET })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it("answers null for an identified basket with another buyer's session", async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: OTHER_CUSTOMER_USER_ID })
    const { services } = makeServices({ basket: IDENTIFIED_BASKET })
    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
  })

  it.each([
    ['cookie', { cookie: 'customer_auth_token=jwt' }],
    ['Bearer', { authorization: 'Bearer jwt' }],
  ])('resolves an identified basket with its own session as %s', async (_label, headers) => {
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: CUSTOMER_USER_ID })
    const { services } = makeServices({ basket: IDENTIFIED_BASKET })
    const request = makeRequest(headers)

    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), request, TOKEN)).resolves.toEqual(IDENTIFIED_BASKET)
    expect(mockGetCustomerAuthFromRequest).toHaveBeenCalledWith(request)
  })

  it('answers null for an identified basket when customer_accounts is disabled', async () => {
    mockModuleState.registry = true
    mockModuleState.enabled = false
    mockGetCustomerAuthFromRequest.mockResolvedValue({ sub: CUSTOMER_USER_ID })
    const { services } = makeServices({ basket: IDENTIFIED_BASKET })

    await expect(resolveIdentifiedBuyerBasket(makeContainer(services), makeRequest(), TOKEN)).resolves.toBeNull()
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })
})

describe('buyer error responses', () => {
  it('answers the unknown-cart 404 with a translated body and no-store', async () => {
    const response = await unknownCartResponse()
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 't:assisted_selling.errors.cart_not_found:Basket not found.', code: 'cart_not_found' })
  })

  it('answers thread_not_found when the binding holds but no open thread exists', async () => {
    const response = await threadNotFoundResponse()
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({ code: 'thread_not_found' })
  })

  it('maps a CrudHttpError to its translated body', async () => {
    const response = await mapAssistedSellingBuyerRouteError(
      new CrudHttpError(409, { error: 'assisted_selling.errors.cart_not_active', code: 'cart_not_active' }),
    )
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 't:assisted_selling.errors.cart_not_active:assisted_selling.errors.cart_not_active', code: 'cart_not_active' })
  })

  it('maps a command interceptor rejection to its body', async () => {
    const rejection = new CommandInterceptorError('[internal] blocked', { status: 422, body: { error: 'blocked', code: 'blocked' } })
    const response = await mapAssistedSellingBuyerRouteError(rejection)
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'blocked', code: 'blocked' })
  })

  it('maps a ZodError to 400 invalidInput with the issues', async () => {
    const parsed = z.object({ body: z.string() }).safeParse({})
    const response = await mapAssistedSellingBuyerRouteError(parsed.error)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('invalidInput'), issues: expect.any(Array) })
  })

  it('maps anything else to 500 and reports it', async () => {
    const failure = new Error('[internal] boom')
    const response = await mapAssistedSellingBuyerRouteError(failure)
    expect(response.status).toBe(500)
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.buyer_route_failed' })
    expect(JSON.stringify(await response.json())).not.toContain('boom')
  })
})
