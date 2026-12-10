import * as React from 'react'
import type { FieldAccessLevel } from '@open-mercato/shared/lib/access/types'
import type { RowActionItem } from '../RowActions'
import { readRecordAccessMeta } from './useRecordAccess'

export const RECORD_ACCESS_GUARDED_ROW_ACTION_IDS: ReadonlySet<string> = new Set(['edit', 'delete'])

type ColumnKeySource = { id?: unknown; accessorKey?: unknown }

export function resolveColumnAccessKeys(column: ColumnKeySource): string[] {
  const keys: string[] = []
  if (typeof column.accessorKey === 'string' && column.accessorKey.length > 0) keys.push(column.accessorKey)
  if (typeof column.id === 'string' && column.id.length > 0 && !keys.includes(column.id)) keys.push(column.id)
  return keys
}

export function resolveRowFieldAccessLevel(row: unknown, keys: readonly string[]): FieldAccessLevel | undefined {
  const meta = readRecordAccessMeta(row)
  if (!meta?.fields) return undefined
  for (const key of keys) {
    const level = meta.fields[key]
    if (level) return level
  }
  return undefined
}

export function collectAccessHiddenColumnIds(
  rows: readonly unknown[],
  columns: readonly ColumnKeySource[],
): string[] {
  if (rows.length === 0) return []
  const rowMetas = rows.map((row) => readRecordAccessMeta(row))
  if (rowMetas.some((meta) => !meta?.fields)) return []
  const hidden: string[] = []
  for (const column of columns) {
    const keys = resolveColumnAccessKeys(column)
    if (!keys.length) continue
    const everyRowHidden = rowMetas.every((meta) => keys.some((key) => meta?.fields?.[key] === 'hidden'))
    if (everyRowHidden) hidden.push(typeof column.id === 'string' && column.id.length > 0 ? column.id : keys[0])
  }
  return hidden
}

export function rowDeniesEdit(row: unknown): boolean {
  return readRecordAccessMeta(row)?.canEdit === false
}

export function disableGuardedRowActionItems(items: RowActionItem[]): RowActionItem[] {
  let changed = false
  const next = items.map((item) => {
    const guarded = item.destructive === true || (typeof item.id === 'string' && RECORD_ACCESS_GUARDED_ROW_ACTION_IDS.has(item.id))
    if (!guarded || item.disabled) return item
    changed = true
    return { ...item, disabled: true }
  })
  return changed ? next : items
}

export function applyRecordAccessToRowActionsNode(node: React.ReactNode, row: unknown): React.ReactNode {
  if (!rowDeniesEdit(row) || !React.isValidElement(node)) return node
  const items = (node.props as { items?: RowActionItem[] }).items
  if (!Array.isArray(items)) return node
  const nextItems = disableGuardedRowActionItems(items)
  if (nextItems === items) return node
  return React.cloneElement(node as React.ReactElement<{ items?: RowActionItem[] }>, { items: nextItems })
}
