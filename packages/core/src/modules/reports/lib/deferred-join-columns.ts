import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import type { DeferredJoinColumn } from './sql/aggregate'

type Scope = {
  tenantId: string
  organizationId: string
  extensions?: QueryOptions['extensions']
}

const MAX_KEYS_PER_READ = 100

/**
 * Replace the joined row keys that `runDetail` returned for encrypted joined
 * columns with their values, read through the QueryEngine of the joined
 * entity: the engine decrypts and applies the tenant and organization scope.
 * One read per joined entity and page of keys. A key the engine does not
 * return (out of scope, deleted) leaves the value empty.
 */
export async function readDeferredJoinColumns(
  queryEngine: QueryEngine,
  rows: { values: Record<string, unknown> }[],
  deferred: readonly DeferredJoinColumn[],
  scope: Scope,
): Promise<void> {
  if (!deferred.length || !rows.length) return
  const byJoin = new Map<string, DeferredJoinColumn[]>()
  for (const column of deferred) {
    const list = byJoin.get(column.joinId) ?? []
    list.push(column)
    byJoin.set(column.joinId, list)
  }
  for (const columns of byJoin.values()) {
    const { entityType, keyColumn } = columns[0]
    const keys = new Set<string>()
    for (const row of rows) {
      for (const column of columns) {
        const key = row.values[column.alias]
        if (key !== null && key !== undefined && key !== '') keys.add(String(key))
      }
    }
    const byKey = new Map<string, Record<string, unknown>>()
    const all = Array.from(keys)
    for (let start = 0; start < all.length; start += MAX_KEYS_PER_READ) {
      const chunk = all.slice(start, start + MAX_KEYS_PER_READ)
      const result = await queryEngine.query(entityType as never, {
        fields: Array.from(new Set([keyColumn, ...columns.map((column) => column.column)])),
        filters: [{ field: keyColumn, op: 'in', value: chunk }],
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        page: { page: 1, pageSize: chunk.length },
        ...(scope.extensions ? { extensions: scope.extensions } : {}),
      })
      for (const item of result.items as Record<string, unknown>[]) byKey.set(String(item[keyColumn]), item)
    }
    for (const row of rows) {
      for (const column of columns) {
        const key = row.values[column.alias]
        const source = key === null || key === undefined ? undefined : byKey.get(String(key))
        row.values[column.alias] = source?.[column.column] ?? null
      }
    }
  }
}
