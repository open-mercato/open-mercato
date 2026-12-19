/** @jest-environment node */
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { POST } from '../validate/route'

const mockValidateInventoryImport = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: () => undefined,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))

jest.mock('../../../../lib/inventoryImportService', () => ({
  applyInventoryImport: jest.fn(),
  validateInventoryImport: (...args: unknown[]) => mockValidateInventoryImport(...args),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

describe('WMS inventory import validate route duplicate headers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
  })

  it('returns 400 with conflicting column positions for duplicate CSV headers before validation service runs', async () => {
    const response = await POST(new Request('https://example.test/api/wms/inventory/import/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantId,
        organizationId,
        csv: 'warehouse_code,location_code,sku,quantity,quantity\nWH,A,X,4,40\n',
      }),
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('columns 4, 5'),
      conflicts: [
        expect.objectContaining({
          targetField: 'quantity',
          columnIndices: [3, 4],
          positions: [4, 5],
          reason: 'duplicate_target_field',
        }),
      ],
    })
    expect(mockValidateInventoryImport).not.toHaveBeenCalled()
  })
})
