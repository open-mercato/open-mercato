'use client'

import * as React from 'react'
import {
  RECORD_ACCESS_META_KEY,
  type FieldAccessLevel,
  type RecordAccessMeta,
} from '@open-mercato/shared/lib/access/types'

export type RecordAccessState = {
  hasAccessMeta: boolean
  canEdit: boolean
  levelOf: (field: string) => FieldAccessLevel
  isHidden: (field: string) => boolean
  isReadOnly: (field: string) => boolean
  isMasked: (field: string) => boolean
}

const FIELD_ACCESS_LEVELS: ReadonlySet<string> = new Set(['editable', 'read_only', 'masked', 'hidden'])

export function readRecordAccessMeta(record: unknown): RecordAccessMeta | null {
  if (!record || typeof record !== 'object') return null
  const raw = (record as Record<string, unknown>)[RECORD_ACCESS_META_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const source = raw as Record<string, unknown>
  const meta: RecordAccessMeta = {}
  if (typeof source.canEdit === 'boolean') meta.canEdit = source.canEdit
  if (source.fields && typeof source.fields === 'object' && !Array.isArray(source.fields)) {
    const fields: Record<string, FieldAccessLevel> = {}
    for (const [field, level] of Object.entries(source.fields as Record<string, unknown>)) {
      if (typeof level === 'string' && FIELD_ACCESS_LEVELS.has(level)) fields[field] = level as FieldAccessLevel
    }
    meta.fields = fields
  }
  return meta
}

export function resolveFieldAccessLevel(meta: RecordAccessMeta | null, field: string): FieldAccessLevel {
  return meta?.fields?.[field] ?? 'editable'
}

export function buildRecordAccessState(record: unknown): RecordAccessState {
  const meta = readRecordAccessMeta(record)
  const levelOf = (field: string) => resolveFieldAccessLevel(meta, field)
  return {
    hasAccessMeta: meta !== null,
    canEdit: meta?.canEdit !== false,
    levelOf,
    isHidden: (field) => levelOf(field) === 'hidden',
    isReadOnly: (field) => {
      const level = levelOf(field)
      return level === 'read_only' || level === 'masked'
    },
    isMasked: (field) => levelOf(field) === 'masked',
  }
}

export function stripRecordAccessMeta<T extends Record<string, unknown>>(values: T): T {
  if (!(RECORD_ACCESS_META_KEY in values)) return values
  const next: Record<string, unknown> = { ...values }
  delete next[RECORD_ACCESS_META_KEY]
  return next as T
}

export function withRecordAccessMeta<T extends object>(values: T, record: unknown): T {
  const accessSource =
    record && typeof record === 'object' ? (record as Record<string, unknown>)[RECORD_ACCESS_META_KEY] : undefined
  if (accessSource === undefined) return values
  return { ...values, [RECORD_ACCESS_META_KEY]: accessSource }
}

export function useRecordAccess(record: unknown): RecordAccessState {
  const accessSource =
    record && typeof record === 'object' ? (record as Record<string, unknown>)[RECORD_ACCESS_META_KEY] : undefined
  return React.useMemo(
    () => buildRecordAccessState(accessSource === undefined ? null : { [RECORD_ACCESS_META_KEY]: accessSource }),
    [accessSource],
  )
}

export default useRecordAccess
