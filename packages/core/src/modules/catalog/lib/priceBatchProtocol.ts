import type { OperationMetadataPayload } from '@open-mercato/shared/lib/commands/operationMetadata'

export const CATALOG_PRICE_BATCH_MAX_ROWS = 50

export type CatalogPriceBatchRequest = {
  upserts?: Array<Record<string, unknown> & { id?: string; expectedUpdatedAt?: string }>
  deletes?: Array<{ id: string; expectedUpdatedAt: string }>
}

type CatalogPriceBatchRow = {
  index: number
  action: 'create' | 'update' | 'delete'
}

export type CatalogPriceBatchFailure = CatalogPriceBatchRow & {
  ok: false
  id?: string
  status: number
  error: string
  code?: string
  currentUpdatedAt?: string
  expectedUpdatedAt?: string
}

export type CatalogPriceBatchResult = CatalogPriceBatchFailure | (CatalogPriceBatchRow & {
  ok: true
  id: string
  updatedAt: string | null
  operation?: OperationMetadataPayload
})

export type CatalogPriceBatchResponse = { results: CatalogPriceBatchResult[] }
