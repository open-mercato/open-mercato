import { decryptWithAesGcm, encryptWithAesGcm, isRotationCiphertextShape } from '@open-mercato/shared/lib/encryption/aes'
import type { RotationKeyProviders } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { parseRotationJson } from '@open-mercato/shared/lib/encryption/rotationJson'
import {
  quoteMaintenanceIdentifier,
  readMaintenanceBatches,
  verifyMaintenanceBatch,
  writeMaintenanceRow,
  type MaintenanceConnection,
  type MaintenanceRow,
  type MaintenanceScope,
} from './rotation-maintenance'

export const unmappedRotationStores = [
  { table: 'custom_field_values', textColumns: ['value_text', 'value_multiline'] },
  { table: 'api_keys', textColumns: ['session_secret_encrypted'] },
  { table: 'module_configs', textColumns: ['value_json'] },
] as const

export function isWebSearchRotationRow(row: MaintenanceRow): boolean {
  return row.module_id === 'agent_orchestrator' && row.name === 'web_search'
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export async function transformWebSearchCiphertexts(
  value: unknown,
  transform: (ciphertext: string) => Promise<string>,
): Promise<unknown> {
  const configuration = record(value)
  const options = record(configuration?.adapterOptions)
  if (!configuration || !options) return value
  const next = { ...options }
  let changed = false
  for (const [adapterId, settings] of Object.entries(options)) {
    const fields = record(settings)
    if (!fields) continue
    for (const [name, field] of Object.entries(fields)) {
      if (!isRotationCiphertextShape(field)) continue
      const result = await transform(field)
      if (result === field) continue
      next[adapterId] = { ...record(next[adapterId]), [name]: result }
      changed = true
    }
  }
  return changed ? { ...configuration, adapterOptions: next } : value
}

type Options = {
  scope: { tenantId: string | null; organizationId: string | null }
  connection: MaintenanceConnection
  dryRun: boolean
  previousKey: (id: string) => Promise<string | undefined>
  targetKey: (id: string) => Promise<string | undefined>
  providers?: RotationKeyProviders
  ownsColumn?: (table: string, scope: MaintenanceScope, column: string) => boolean
  beforeBatch: () => Promise<void>
}

export async function rotateUnmappedStores(options: Options): Promise<number> {
  const { connection, dryRun, providers, scope } = options
  let updated = 0
  for (const { table, textColumns } of unmappedRotationStores) {
    const present = await connection.execute('SELECT to_regclass(?)::text AS relation', [`public.${table}`]) as { relation: string | null }[]
    if (!present[0]?.relation) continue
    const name = `"public".${quoteMaintenanceIdentifier(table)}`
    const config = table === 'module_configs'
    const columns = new Map<string, 'json' | null>(textColumns.map(column => [column, config ? 'json' : null]))
    if (config) {
      columns.set('module_id', null)
      columns.set('name', null)
    }
    const predicate = config ? " AND module_id = 'agent_orchestrator' AND name = 'web_search'" : ''
    const scopes = await connection.execute(
      `SELECT DISTINCT tenant_id::text AS "tenantId", organization_id::text AS "organizationId" FROM ${name}
       WHERE tenant_id IS NOT NULL AND (?::uuid IS NULL OR tenant_id = ?::uuid)
       AND (?::uuid IS NULL OR organization_id = ?::uuid)${predicate} ORDER BY 1, 2 LIMIT 1001`,
      [scope.tenantId, scope.tenantId, scope.organizationId, scope.organizationId],
    ) as Array<MaintenanceScope & { tenantId: string }>
    if (scopes.length > 1000) throw new Error('[internal] Unmapped rotation store scope exceeds supported bound')
    for (const rowScope of scopes) {
      const operationId = JSON.stringify(['unmapped-store-v1', table, rowScope.tenantId, rowScope.organizationId])
      const target = await options.targetKey(rowScope.tenantId)
      const previous = await options.previousKey(rowScope.tenantId)
      const cursor = await providers?.resumeCursor?.(operationId)
      await options.beforeBatch()
      const rowFilters = config ? { module_id: 'agent_orchestrator', name: 'web_search' } : undefined
      for await (const batch of readMaintenanceBatches(connection, name, columns, ['id'], rowScope, providers?.batchSize, cursor, rowFilters)) {
        await options.beforeBatch()
        const writes: Array<{ row: MaintenanceRow; updates: MaintenanceRow }> = []
        for (const row of batch) {
          providers?.signal?.throwIfAborted()
          const changes: MaintenanceRow = {}
          let wouldChange = false
          const rotate = async (value: string): Promise<string> => {
            if (target && decryptWithAesGcm(value, target, { requireValidUtf8: true }) !== null) return value
            const plaintext = previous ? decryptWithAesGcm(value, previous, { requireValidUtf8: true }) : null
            if (plaintext === null) {
              throw new Error(
                `[internal] Could not authenticate a value in ${table} (row=${String(row.id ?? 'unknown')}, tenant=${rowScope.tenantId}, org=${rowScope.organizationId ?? 'null'}) with the rotation keys`,
              )
            }
            wouldChange = true
            if (dryRun) return value
            if (!target) throw new Error(`[internal] Could not resolve the target key for ${table}`)
            return encryptWithAesGcm(plaintext, target).raw
          }
          if (config) {
            if (options.ownsColumn?.(table, rowScope, 'value_json') || typeof row.value_json !== 'string' || !isWebSearchRotationRow(row)) continue
            const value = parseRotationJson(row.value_json)
            const next = await transformWebSearchCiphertexts(value, rotate)
            if (next !== value) changes.value_json = JSON.stringify(next)
          } else {
            for (const column of textColumns) {
              if (options.ownsColumn?.(table, rowScope, column)) continue
              const value = row[column]
              if (!isRotationCiphertextShape(value)) continue
              const next = await rotate(value)
              if (next !== value) changes[column] = next
            }
          }
          if (!wouldChange) continue
          updated += 1
          if (!dryRun) {
            await writeMaintenanceRow(connection, name, ['id'], row, changes, rowScope, false, columns)
            if (providers) writes.push({ row, updates: changes })
          }
        }
        if (writes.length) await verifyMaintenanceBatch(connection, name, ['id'], writes, rowScope, columns)
        if (!dryRun && providers?.checkpointBatch) {
          await providers.checkpointBatch({ operationId, cursor: [String(batch[batch.length - 1]!.id)], readRows: batch.length, writtenRows: writes.length })
        }
      }
    }
  }
  return updated
}
