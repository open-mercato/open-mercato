import type { DataMapping, FieldMapping } from '../../data_sync/lib/adapter'

export type SyncExcelFieldMapping = FieldMapping & {
  externalColumnIndex?: number
}

export type SyncExcelDataMapping = Omit<DataMapping, 'fields'> & {
  fields: SyncExcelFieldMapping[]
  unmappedColumns?: string[]
  unmappedColumnIndices?: number[]
}

export type SyncExcelMappingConflictReason =
  | 'ambiguous_header'
  | 'duplicate_column_index'
  | 'invalid_column_index'
  | 'header_mismatch'

export type SyncExcelMappingConflict = {
  externalField: string
  localField: string
  columnIndices: number[]
  positions: number[]
  reason: SyncExcelMappingConflictReason
}

export type ResolvedSyncExcelFieldMapping = {
  field: SyncExcelFieldMapping
  columnIndex: number | null
}

export type ResolvedSyncExcelMapping =
  | {
    ok: true
    fields: ResolvedSyncExcelFieldMapping[]
    columnIndexByField: Map<SyncExcelFieldMapping, number | null>
  }
  | {
    ok: false
    error: string
    conflicts: SyncExcelMappingConflict[]
  }

export class SyncExcelMappingError extends Error {
  readonly conflicts: SyncExcelMappingConflict[]

  constructor(message: string, conflicts: SyncExcelMappingConflict[]) {
    super(message)
    this.name = 'SyncExcelMappingError'
    this.conflicts = conflicts
  }
}

export function normalizeCsvHeaderLabel(header: string, index: number): string {
  const trimmed = header.trim()
  return trimmed.length > 0 ? trimmed : `Column ${index + 1}`
}

export function buildHeaderPositionsMap(headers: string[]): Map<string, number[]> {
  const positions = new Map<string, number[]>()
  headers.forEach((header, index) => {
    const label = normalizeCsvHeaderLabel(header, index)
    const existing = positions.get(label)
    if (existing) {
      existing.push(index)
    } else {
      positions.set(label, [index])
    }
  })
  return positions
}

export function hasDuplicateCsvHeaders(headers: string[]): boolean {
  const positions = buildHeaderPositionsMap(headers)
  for (const indices of positions.values()) {
    if (indices.length > 1) return true
  }
  return false
}

export function findDuplicateHeaderLabels(headers: string[]): Set<string> {
  const duplicates = new Set<string>()
  for (const [label, indices] of buildHeaderPositionsMap(headers).entries()) {
    if (indices.length > 1) duplicates.add(label)
  }
  return duplicates
}

function formatPositions(positions: number[]): string {
  return positions.join(', ')
}

function formatConflictMessage(conflict: SyncExcelMappingConflict, headers: string[]): string {
  if (conflict.reason === 'ambiguous_header') {
    return `Ambiguous column mapping for "${conflict.externalField}" (columns ${formatPositions(conflict.positions)}). Select a specific column position before importing.`
  }
  if (conflict.reason === 'duplicate_column_index') {
    const columnIndex = conflict.columnIndices[0]
    const label = columnIndex !== undefined && columnIndex >= 0 && columnIndex < headers.length
      ? normalizeCsvHeaderLabel(headers[columnIndex], columnIndex)
      : conflict.externalField
    return `Column ${conflict.positions[0]} ("${label}") is mapped more than once. Keep a single mapping per source column.`
  }
  if (conflict.reason === 'header_mismatch') {
    const columnIndex = conflict.columnIndices[0]
    const actual = columnIndex !== undefined && columnIndex >= 0 && columnIndex < headers.length
      ? normalizeCsvHeaderLabel(headers[columnIndex], columnIndex)
      : ''
    return `Column ${conflict.positions[0]} has header "${actual}" instead of "${conflict.externalField}". Select the column position again before importing.`
  }
  return `Invalid column position ${formatPositions(conflict.positions)} for "${conflict.externalField}". Select a valid column position before importing.`
}

export function resolveSyncExcelMapping(
  headers: string[],
  mapping: Pick<SyncExcelDataMapping, 'fields'>,
): ResolvedSyncExcelMapping {
  const normalizedHeaders = headers.map((header, index) => normalizeCsvHeaderLabel(header, index))
  const positionsByHeader = buildHeaderPositionsMap(normalizedHeaders)
  const claimedIndices = new Set<number>()
  const conflicts: SyncExcelMappingConflict[] = []
  const fields: ResolvedSyncExcelFieldMapping[] = []
  const columnIndexByField = new Map<SyncExcelFieldMapping, number | null>()

  for (const field of mapping.fields) {
    if (typeof field.externalColumnIndex === 'number') {
      const index = field.externalColumnIndex
      if (!Number.isInteger(index) || index < 0 || index >= normalizedHeaders.length) {
        conflicts.push({
          externalField: field.externalField,
          localField: field.localField,
          columnIndices: [index],
          positions: [index + 1],
          reason: 'invalid_column_index',
        })
        continue
      }

      const expectedLabel = normalizeCsvHeaderLabel(field.externalField, index)
      if (normalizedHeaders[index] !== expectedLabel) {
        conflicts.push({
          externalField: field.externalField,
          localField: field.localField,
          columnIndices: [index],
          positions: [index + 1],
          reason: 'header_mismatch',
        })
        continue
      }

      if (claimedIndices.has(index)) {
        conflicts.push({
          externalField: field.externalField,
          localField: field.localField,
          columnIndices: [index],
          positions: [index + 1],
          reason: 'duplicate_column_index',
        })
        continue
      }

      claimedIndices.add(index)
      fields.push({ field, columnIndex: index })
      columnIndexByField.set(field, index)
      continue
    }

    const label = field.externalField.trim()
    const matches = positionsByHeader.get(label) ?? []
    if (matches.length > 1) {
      conflicts.push({
        externalField: field.externalField,
        localField: field.localField,
        columnIndices: matches,
        positions: matches.map((index) => index + 1),
        reason: 'ambiguous_header',
      })
      continue
    }

    if (matches.length === 0) {
      fields.push({ field, columnIndex: null })
      columnIndexByField.set(field, null)
      continue
    }

    const index = matches[0]
    if (claimedIndices.has(index)) {
      conflicts.push({
        externalField: field.externalField,
        localField: field.localField,
        columnIndices: [index],
        positions: [index + 1],
        reason: 'duplicate_column_index',
      })
      continue
    }

    claimedIndices.add(index)
    fields.push({ field, columnIndex: index })
    columnIndexByField.set(field, index)
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      error: conflicts.map((conflict) => formatConflictMessage(conflict, normalizedHeaders)).join(' '),
      conflicts,
    }
  }

  return {
    ok: true,
    fields,
    columnIndexByField,
  }
}

export function assertResolvedSyncExcelMapping(
  headers: string[],
  mapping: Pick<SyncExcelDataMapping, 'fields'>,
): Extract<ResolvedSyncExcelMapping, { ok: true }> {
  const resolved = resolveSyncExcelMapping(headers, mapping)
  if (!resolved.ok) {
    throw new SyncExcelMappingError(resolved.error, resolved.conflicts)
  }
  return resolved
}
