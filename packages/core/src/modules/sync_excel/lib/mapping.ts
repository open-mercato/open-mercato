import type { SyncExcelDataMapping, SyncExcelFieldMapping } from './source-mapping'
import { normalizeCsvHeaderLabel } from './source-mapping'
import { detectCustomersPersonMapping } from './column-detector'

export type SuggestedMapping = SyncExcelDataMapping & {
  unmappedColumns: string[]
  unmappedColumnIndices?: number[]
}

export function buildSuggestedMapping(entityType: string, headers: string[]): SuggestedMapping {
  if (entityType === 'customers.person') {
    return detectCustomersPersonMapping(headers)
  }

  return {
    entityType,
    matchStrategy: 'custom',
    fields: [] as SyncExcelFieldMapping[],
    unmappedColumns: headers.map((header, index) => normalizeCsvHeaderLabel(header, index)),
    unmappedColumnIndices: headers.map((_, index) => index),
  }
}
