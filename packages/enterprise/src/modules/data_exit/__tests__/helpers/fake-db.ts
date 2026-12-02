import type { TableDescriptor } from '../../lib/scope'
import type { SqlExecutor } from '../../lib/tableJsonExporter'

export const TENANT = '11111111-1111-4111-8111-111111111111'
export const OTHER = '22222222-2222-4222-8222-222222222222'

export type Row = Record<string, unknown>

export function uuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

export function makeDatabase(options: { fileSize?: number } = {}): Record<string, Row[]> {
  const fileSize = options.fileSize ?? 20_000
  const notes: Row[] = []
  for (let index = 1; index <= 2600; index++) {
    notes.push({ id: uuid(index), tenant_id: index % 10 === 0 ? OTHER : TENANT, body: `note ${index} `.repeat(8) })
  }
  const attachments: Row[] = []
  for (let index = 1; index <= 6; index++) {
    attachments.push({
      id: uuid(100000 + index),
      tenant_id: TENANT,
      organization_id: null,
      partition_code: 'privateAttachments',
      file_name: `f${index}.bin`,
      mime_type: 'application/octet-stream',
      file_size: fileSize,
      storage_driver: 'local',
      storage_path: `p/${index}`,
      entity_id: null,
      record_id: null,
      created_at: null,
    })
  }
  return { notes, attachments }
}

export function makeExec(db: Record<string, Row[]>): SqlExecutor {
  return async (sql, params) => {
    const table = /from "(\w+)"/.exec(sql)?.[1]
    if (!table || !db[table]) return []
    if (sql.includes('"id" in (')) {
      const ids = new Set(params.slice(1) as string[])
      return db[table].filter((row) => row.tenant_id === params[0] && ids.has(row.id as string))
    }
    if (sql.startsWith('select count')) return [{ count: db[table].filter((row) => row.tenant_id === params[0]).length }]
    const limit = params[params.length - 1] as number
    const after = params.length === 3 ? (params[1] as string) : null
    return db[table]
      .filter((row) => row.tenant_id === params[0] && (after === null || (row.id as string) > after))
      .sort((left, right) => String(left.id).localeCompare(String(right.id)))
      .slice(0, limit)
  }
}

export const tables: TableDescriptor[] = [
  { entityId: 'notes:note', moduleId: 'notes', tableName: 'notes', columns: ['id', 'tenant_id', 'body'], primaryKey: ['id'], relations: [] },
  {
    entityId: 'attachments:attachment',
    moduleId: 'attachments',
    tableName: 'attachments',
    columns: ['id', 'tenant_id', 'organization_id', 'partition_code', 'file_name', 'mime_type', 'file_size', 'storage_driver', 'storage_path'],
    primaryKey: ['id'],
    relations: [],
  },
]

