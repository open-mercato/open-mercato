import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getOperationStorageKey, pushOperation } from '@open-mercato/ui/backend/operations/store'
import { readApiResultOrThrow, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import {
  CATALOG_PRICE_BATCH_MAX_ROWS,
  type CatalogPriceBatchRequest,
  type CatalogPriceBatchResult,
} from '../../../lib/priceBatchProtocol'
import { savePriceBatch } from '../savePriceBatch'

jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  getOperationStorageKey: jest.fn(), pushOperation: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(), readScopedApiRequestHeaders: jest.fn(),
}))

const priceVersion = '2026-12-23T09:00:00.000Z'
const operation = {
  id: 'op-1', undoToken: 'undo-1', commandId: 'catalog.prices.create', actionLabel: null,
  resourceKind: 'catalog.price', resourceId: 'new-price', executedAt: priceVersion,
}
const t = (key: string) => key

describe('savePriceBatch', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(readScopedApiRequestHeaders).mockReturnValue({
      [OPTIMISTIC_LOCK_HEADER_NAME]: 'parent-version',
      'x-om-extension': 'keep',
    })
    jest.mocked(getOperationStorageKey).mockReturnValue('catalog-scope')
  })

  it('respects the combined row limit and translates indices across chunks', async () => {
    const onResult = jest.fn()
    jest.mocked(readApiResultOrThrow).mockImplementation(async (_url, init) => {
      const { upserts = [], deletes = [] } = JSON.parse(String(init?.body)) as CatalogPriceBatchRequest
      return { results: [
        ...upserts.map(({ id }, index): CatalogPriceBatchResult => ({
          index, action: 'update', id: id!, ok: true, updatedAt: priceVersion,
        })),
        ...deletes.map(({ id }, index): CatalogPriceBatchResult => ({
          index, action: 'delete', id, ok: false, status: 409, error: 'record_modified',
        })),
      ] }
    })
    const upserts = Array.from({ length: CATALOG_PRICE_BATCH_MAX_ROWS + 1 }, (_, index) => ({
      id: `price-${index}`, expectedUpdatedAt: priceVersion,
    }))
    const deletes = [{ id: 'delete-1', expectedUpdatedAt: priceVersion }]

    const failures = await savePriceBatch({ upserts, deletes }, t, onResult)

    const calls = jest.mocked(readApiResultOrThrow).mock.calls
    expect(calls).toHaveLength(2)
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
      upserts: upserts.slice(0, CATALOG_PRICE_BATCH_MAX_ROWS), deletes: [],
    })
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({
      upserts: upserts.slice(CATALOG_PRICE_BATCH_MAX_ROWS), deletes,
    })
    const headers = new Headers(calls[0][1]?.headers)
    expect(headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
    expect(headers.get('x-om-extension')).toBe('keep')
    expect(calls[0][2]).toMatchObject({ inheritScopedHeaders: false })
    expect(onResult).toHaveBeenNthCalledWith(CATALOG_PRICE_BATCH_MAX_ROWS + 1, expect.objectContaining({
      action: 'update', index: CATALOG_PRICE_BATCH_MAX_ROWS, ok: true,
    }))
    expect(failures).toEqual([{ action: 'delete', index: 0, id: 'delete-1', ok: false, status: 409, error: 'record_modified' }])
  })

  it('registers acknowledged price undo metadata for the active operation owner', async () => {
    jest.mocked(readApiResultOrThrow).mockResolvedValue({
      results: [{ index: 0, action: 'create', id: 'new-price', ok: true, updatedAt: priceVersion, operation }],
    })

    expect(await savePriceBatch({ upserts: [{}] }, t)).toEqual([])
    expect(pushOperation).toHaveBeenCalledWith(operation)
  })
})
