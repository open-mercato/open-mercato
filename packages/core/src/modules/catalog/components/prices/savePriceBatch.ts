import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { getOperationStorageKey, pushOperation } from '@open-mercato/ui/backend/operations/store'
import { readApiResultOrThrow, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import {
  CATALOG_PRICE_BATCH_MAX_ROWS,
  type CatalogPriceBatchFailure,
  type CatalogPriceBatchRequest,
  type CatalogPriceBatchResponse,
  type CatalogPriceBatchResult,
} from '../../lib/priceBatchProtocol'

export async function savePriceBatch(
  { upserts = [], deletes = [] }: CatalogPriceBatchRequest,
  t: TranslateFn,
  onResult?: (result: CatalogPriceBatchResult) => void,
): Promise<CatalogPriceBatchFailure[]> {
  if (!upserts.length && !deletes.length) return []
  const headers = new Headers(readScopedApiRequestHeaders())
  headers.delete(OPTIMISTIC_LOCK_HEADER_NAME)
  headers.set('content-type', 'application/json')
  const operationOwner = getOperationStorageKey()
  const failures: CatalogPriceBatchFailure[] = []
  for (let offset = 0; offset < upserts.length + deletes.length; offset += CATALOG_PRICE_BATCH_MAX_ROWS) {
    const end = offset + CATALOG_PRICE_BATCH_MAX_ROWS
    const deleteOffset = Math.max(0, offset - upserts.length)
    const chunkUpserts = upserts.slice(offset, end)
    const chunkDeletes = deletes.slice(deleteOffset, Math.max(0, end - upserts.length))
    const response = await readApiResultOrThrow<CatalogPriceBatchResponse>(
      '/api/catalog/prices/batch',
      { method: 'POST', headers, body: JSON.stringify({ upserts: chunkUpserts, deletes: chunkDeletes }) },
      { inheritScopedHeaders: false, errorMessage: t('catalog.prices.batch.saveError') },
    )
    if (!Array.isArray(response.results) || response.results.length !== chunkUpserts.length + chunkDeletes.length) {
      throw createCrudFormError(t('catalog.prices.batch.saveError'))
    }
    for (const result of response.results) {
      const index = result.index + (result.action === 'delete' ? deleteOffset : offset)
      const indexedResult = { ...result, index }
      if (!indexedResult.ok) failures.push(indexedResult)
      else if (indexedResult.operation && operationOwner && operationOwner === getOperationStorageKey()) {
        pushOperation(indexedResult.operation)
      }
      onResult?.(indexedResult)
    }
  }
  return failures
}

export function createPriceBatchFormError(failures: CatalogPriceBatchFailure[], t: TranslateFn) {
  const message = t('catalog.prices.batch.rowsFailed', undefined, { failed: failures.length })
  const error = createCrudFormError(message, { prices: message })
  const conflict = failures.find((failure) => failure.code === OPTIMISTIC_LOCK_CONFLICT_CODE)
    ?? failures.find((failure) => failure.status === 409)
  return conflict ? Object.assign(error, { status: conflict.status, body: conflict }) : error
}
