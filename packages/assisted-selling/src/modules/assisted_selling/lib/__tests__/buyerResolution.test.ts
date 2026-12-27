const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: () => ({ reportError: mockReportError }) }))

import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTargetBuyerContext } from '../buyerResolution'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  storeId: '33333333-3333-4333-8333-333333333333',
}
const assortmentScope = { mode: 'all' }
const resolved = {
  tenantId: scope.tenantId,
  organizationId: scope.organizationId,
  storeId: scope.storeId,
  customerId: 'person-new',
  customerIds: ['person-new', 'company-new'],
  customerUserId: 'cu-1',
  customerGroupIds: ['group-1'],
  priceKindId: 'kind-1',
  taxMode: 'gross' as const,
  currencyCode: 'EUR',
  buyerDigest: 'digest-1',
  assortmentScope,
}

function container(services: Record<string, unknown>) {
  return {
    resolve: (name: string) => {
      if (!(name in services)) throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
      return services[name]
    },
  }
}

async function unavailable(promise: Promise<unknown>) {
  const error = await promise.catch((err: unknown) => err)
  expect(isCrudHttpError(error)).toBe(true)
  expect(error).toMatchObject({ status: 503, body: { code: 'assortment_scope_unavailable' } })
}

beforeEach(() => mockReportError.mockClear())

describe('resolveTargetBuyerContext', () => {
  it('passes customerUserId alone when the basket has one, never the stored customerId (D-R5-SF2)', async () => {
    const resolveForBuyer = jest.fn(async () => resolved)

    const context = await resolveTargetBuyerContext(container({ storeContextService: { resolveForBuyer } }), scope, {
      customerId: 'person-stale',
      customerUserId: 'cu-1',
    })

    expect(resolveForBuyer).toHaveBeenCalledWith({ ...scope, customerUserId: 'cu-1' })
    expect(context).toEqual({
      customerId: 'person-new',
      customerIds: ['person-new', 'company-new'],
      customerGroupIds: ['group-1'],
      priceKindId: 'kind-1',
      taxMode: 'gross',
      currencyCode: 'EUR',
      buyerDigest: 'digest-1',
      assortmentScope,
    })
  })

  it('passes customerId when the basket has no customer user, and null for a guest', async () => {
    const resolveForBuyer = jest.fn(async () => resolved)
    const services = container({ storeContextService: { resolveForBuyer } })

    await resolveTargetBuyerContext(services, scope, { customerId: 'person-1', customerUserId: null })
    await resolveTargetBuyerContext(services, scope, { customerId: null, customerUserId: null })

    expect(resolveForBuyer.mock.calls).toEqual([[{ ...scope, customerId: 'person-1' }], [{ ...scope, customerId: null }]])
  })

  it('fails closed without the service or the method', async () => {
    await unavailable(resolveTargetBuyerContext(container({}), scope, { customerId: null, customerUserId: null }))
    await unavailable(resolveTargetBuyerContext(container({ storeContextService: {} }), scope, { customerId: null, customerUserId: null }))
  })

  it('fails closed and reports when the call throws, whatever the error', async () => {
    const refusal = Object.assign(new Error('buyer_out_of_scope'), { code: 'buyer_out_of_scope' })
    const resolveForBuyer = jest.fn(async () => {
      throw refusal
    })

    await unavailable(resolveTargetBuyerContext(container({ storeContextService: { resolveForBuyer } }), scope, { customerId: null, customerUserId: null }))
    expect(mockReportError).toHaveBeenCalledWith(refusal, { module: 'assisted_selling', code: 'assisted_selling.buyer_resolution_failed' })
  })

  it('fails closed when the result has no assortmentScope', async () => {
    const { assortmentScope: _omitted, ...withoutScope } = resolved
    const resolveForBuyer = jest.fn(async () => withoutScope)

    await unavailable(resolveTargetBuyerContext(container({ storeContextService: { resolveForBuyer } }), scope, { customerId: null, customerUserId: null }))
  })
})
