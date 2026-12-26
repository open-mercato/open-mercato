import { compareCodeUnits } from '../lib/resolution'

export type ReadableRowKey = { id: string; entityId: string; recordId: string }

export type ReadableRecordFilter = (entityId: string, recordIds: readonly string[]) => Promise<readonly string[]>

export const READABLE_LISTING_BATCH_SIZE = 500

export async function collectReadableRowIds(
  loadBatch: (offset: number, limit: number) => Promise<ReadableRowKey[]>,
  filterReadable: ReadableRecordFilter,
  batchSize: number = READABLE_LISTING_BATCH_SIZE,
): Promise<string[]> {
  const readableIds: string[] = []
  for (let offset = 0; ; offset += batchSize) {
    const batch = await loadBatch(offset, batchSize)
    if (batch.length === 0) break
    const readable = new Set<string>()
    const entityIds = Array.from(new Set(batch.map((row) => row.entityId))).sort(compareCodeUnits)
    for (const entityId of entityIds) {
      const recordIds = Array.from(new Set(batch.filter((row) => row.entityId === entityId).map((row) => row.recordId)))
      for (const recordId of await filterReadable(entityId, recordIds)) readable.add(`${entityId}:${recordId}`)
    }
    for (const row of batch) {
      if (readable.has(`${row.entityId}:${row.recordId}`)) readableIds.push(row.id)
    }
    if (batch.length < batchSize) break
  }
  return readableIds
}

export function pageOf<T>(values: readonly T[], page: { page: number; pageSize: number }): T[] {
  const start = (page.page - 1) * page.pageSize
  return values.slice(start, start + page.pageSize)
}
