import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
<<<<<<< HEAD
import { validateCrudMutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard'
import { inventoryAdjustSchema } from '../../../../data/validators'
=======
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { inventoryAdjustSchema, inventoryImportApplySchema } from '../../../../data/validators'
>>>>>>> 9a97e548ec (fix(wms): make inventory CSV imports safe to retry and accept semicolons (#12491))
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

<<<<<<< HEAD
=======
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

>>>>>>> 9a97e548ec (fix(wms): make inventory CSV imports safe to retry and accept semicolons (#12491))
describe('WMS inventory import apply attribution', () => {
  beforeEach(() => {
    jest.clearAllMocks()
<<<<<<< HEAD
=======
    validate.mockResolvedValue({ ok: true })
    registerMutationGuards([{
      moduleId: 'wms',
      guards: [{ id: 'wms.test-guard', targetEntity: 'wms.inventory', operations: ['update'], validate }],
    }])
  })

  afterEach(() => registerMutationGuards([]))

  it('rejects repeated row numbers before applying any adjustments', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })

    const response = await POST(importRequest([1, 2, 1]))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      details: [{ code: 'custom', path: ['rows', 2, 'rowNumber'] }],
    })
    expect(validate).not.toHaveBeenCalled()
    expect(executeAdjustment).not.toHaveBeenCalled()
  })

  it('preserves the published import payload schema', () => {
    const payload = importPayload([1, 1])

    expect(inventoryImportApplySchema.safeParse(payload).success).toBe(true)
  })

  it('rejects repeated row numbers introduced by a mutation guard', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    validate.mockResolvedValue({ ok: true, modifiedPayload: { rows: importPayload([1, 1]).rows } })

    const response = await POST(importRequest([1, 2]))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      details: [{ code: 'custom', path: ['rows', 1, 'rowNumber'] }],
    })
    expect(executeAdjustment).not.toHaveBeenCalled()
  })

  it('returns a registry rejection before applying adjustments', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    validate.mockResolvedValue({ ok: false, status: 423, body: { error: 'inventory locked' } })
    const response = await POST(importRequest())
    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'inventory locked' })
    expect(executeAdjustment).not.toHaveBeenCalled()
>>>>>>> 9a97e548ec (fix(wms): make inventory CSV imports safe to retry and accept semicolons (#12491))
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
