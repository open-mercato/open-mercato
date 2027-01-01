/** @jest-environment node */
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import english from '../../../../i18n/en.json'
import polish from '../../../../i18n/pl.json'

let mockLocale: 'en' | 'pl' = 'en'
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: createFallbackTranslator(mockLocale === 'pl' ? polish : english) }),
}))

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
  isSelectionRejectedByFeatureScope: () => false,
  resolveOrganizationScopeForRequest: async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  }),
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
    mockLocale = 'en'
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
  })

  it.each(['en', 'pl'] as const)('returns %s conflicts before validation service runs', async (locale) => {
    mockLocale = locale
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
      error: locale === 'pl' ? 'Wiele kolumn CSV jest mapowanych na „quantity” (kolumny 4, 5). Przed importem przypisz tylko jedną kolumnę do każdego pola docelowego.' : expect.stringContaining('columns 4, 5'),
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

  it('rejects UTF-8 BOM quoted duplicate headers in multipart uploads before validation service runs', async () => {
    const formData = new FormData()
    formData.set('tenantId', tenantId)
    formData.set('organizationId', organizationId)
    formData.set(
      'file',
      new File(
        ['\uFEFF"quantity",warehouse_code,location_code,sku,"quantity"\n4,WH,A,X,40\n'],
        'bom-dup.csv',
        { type: 'text/csv' },
      ),
    )

    const response = await POST(new Request('https://example.test/api/wms/inventory/import/validate', {
      method: 'POST',
      body: formData,
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('columns 1, 5'),
      conflicts: [expect.objectContaining({ targetField: 'quantity', positions: [1, 5], reason: 'duplicate_target_field' })],
    })
    expect(mockValidateInventoryImport).not.toHaveBeenCalled()
  })

  it('passes valid unique-header CSV uploads through to validateInventoryImport', async () => {
    mockValidateInventoryImport.mockResolvedValueOnce({
      ok: true,
      importBatchId: '55555555-5555-4555-8555-555555555555',
      summary: { totalRows: 1, validRows: 1, errorRows: 0, warningRows: 0, skipRows: 0 },
      rows: [],
    })

    const response = await POST(new Request('https://example.test/api/wms/inventory/import/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantId,
        organizationId,
        csv: 'warehouse_code,location_code,sku,quantity\nWH,A,X,4\n',
      }),
    }))

    expect(response.status).toBe(200)
    expect(mockValidateInventoryImport).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rows: [{ warehouseCode: 'WH', locationCode: 'A', sku: 'X', quantity: '4' }],
      }),
    )
  })
})
