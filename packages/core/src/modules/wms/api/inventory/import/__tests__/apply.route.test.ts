import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { validateCrudMutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard'
import { inventoryAdjustSchema, inventoryImportApplySchema } from '../../../../data/validators'
import { POST } from '../apply/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

const executeAdjustment = jest.fn(async (_commandId: string, { input }: { input: unknown }) => {
  inventoryAdjustSchema.parse(input)
  return { result: { movementId: '88888888-8888-4888-8888-888888888888' } }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const services: Record<string, unknown> = {
      em: {
        findOne: jest.fn(async () => null),
        execute: jest.fn(async () => []),
        resetTransactionContext: jest.fn(),
      },
      commandBus: { execute: executeAdjustment },
    }
    return { resolve: (name: string) => services[name] }
  },
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, _key: string, work: (em: unknown) => Promise<unknown>) => work(em),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard', () => ({
  validateCrudMutationGuard: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: async ({ response }: { response: { body: unknown; statusCode: number } }) => ({
    ok: true,
    ...response,
  }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const keyId = '44444444-4444-4444-8444-444444444444'

function importPayload(rowNumbers = [1]) {
  return {
    tenantId,
    organizationId,
    importBatchId: '55555555-5555-4555-8555-555555555555',
    continueOnError: true,
    rows: rowNumbers.map((rowNumber) => ({
      rowNumber,
      warehouseId: '66666666-6666-4666-8666-666666666666',
      locationId: '77777777-7777-4777-8777-777777777777',
      catalogVariantId: '99999999-9999-4999-8999-999999999999',
      quantity: 5,
      delta: 5,
    })),
  }
}

function importRequest(rowNumbers = [1]) {
  return new Request('https://example.test/api/wms/inventory/import/apply', {
    method: 'POST',
    body: JSON.stringify(importPayload(rowNumbers)),
  })
}

describe('WMS inventory import apply attribution', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects repeated row numbers before applying any adjustments', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })

    const response = await POST(importRequest([1, 2, 1]))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      details: [{ code: 'custom', path: ['rows', 2, 'rowNumber'] }],
    })
    expect(validateCrudMutationGuard).not.toHaveBeenCalled()
    expect(executeAdjustment).not.toHaveBeenCalled()
  })

  it('applies synchronously when the optional Progress module is absent', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })

    const response = await POST(new Request('https://example.test/api/wms/inventory/import/apply?async=1', {
      method: 'POST',
      body: JSON.stringify(importPayload()),
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ ok: true, summary: { applied: 1, failed: 0 } })
    expect(executeAdjustment).toHaveBeenCalledTimes(1)
  })

  it('preserves the published import payload schema', () => {
    const payload = importPayload([1, 1])

    expect(inventoryImportApplySchema.safeParse(payload).success).toBe(true)
  })

  it.each([
    ['staff session', { sub: userId }, userId],
    ['API key', { sub: `api_key:${keyId}`, isApiKey: true, keyId }, keyId],
    ['user-bound API key', { sub: `api_key:${keyId}`, isApiKey: true, keyId, userId }, keyId],
  ] as const)('records the UUID actor for an authorized %s', async (_caller, identity, expected) => {
    const auth = { ...identity, tenantId, orgId: organizationId }
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)

    const response = await POST(new Request('https://example.test/api/wms/inventory/import/apply', {
      method: 'POST',
      body: JSON.stringify({
        tenantId,
        organizationId,
        importBatchId: '55555555-5555-4555-8555-555555555555',
        continueOnError: true,
        rows: [{
          rowNumber: 1,
          warehouseId: '66666666-6666-4666-8666-666666666666',
          locationId: '77777777-7777-4777-8777-777777777777',
          catalogVariantId: '99999999-9999-4999-8999-999999999999',
          quantity: 5,
          delta: 5,
        }],
      }),
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      summary: { applied: 1, failed: 0 },
    })
    expect(executeAdjustment).toHaveBeenCalledWith('wms.inventory.adjust', expect.objectContaining({
      input: expect.objectContaining({ performedBy: expected }),
      ctx: expect.objectContaining({ auth }),
    }))
    expect(validateCrudMutationGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: identity.sub }),
    )
  })
})
