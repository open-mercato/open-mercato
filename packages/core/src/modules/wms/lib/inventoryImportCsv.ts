export const INVENTORY_IMPORT_TEMPLATE_HEADERS = [
  'warehouse_code',
  'location_code',
  'sku',
  'quantity',
  'lot_number',
  'serial_number',
] as const

export type InventoryImportTemplateHeader = (typeof INVENTORY_IMPORT_TEMPLATE_HEADERS)[number]

export type InventoryImportRawRow = {
  warehouseCode?: string
  warehouseId?: string
  locationCode?: string
  locationId?: string
  sku?: string
  catalogVariantId?: string
  quantity?: string
  lotNumber?: string
  lotId?: string
  serialNumber?: string
}

const HEADER_ALIASES: Record<string, keyof InventoryImportRawRow> = {
  warehouse_code: 'warehouseCode',
  warehouse: 'warehouseCode',
  warehouse_id: 'warehouseId',
  location_code: 'locationCode',
  location: 'locationCode',
  location_id: 'locationId',
  sku: 'sku',
  variant_sku: 'sku',
  catalog_variant_id: 'catalogVariantId',
  variant_id: 'catalogVariantId',
  quantity: 'quantity',
  qty: 'quantity',
  on_hand: 'quantity',
  quantity_on_hand: 'quantity',
  lot_number: 'lotNumber',
  lot: 'lotNumber',
  lot_id: 'lotId',
  serial_number: 'serialNumber',
  serial: 'serialNumber',
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '_')
}

export function normalizeInventoryHeaderLabel(header: string, index: number): string {
  const trimmed = header.trim()
  return trimmed.length > 0 ? trimmed : `Column ${index + 1}`
}

function buildHeaderPositionsMap(headers: string[]): Map<string, number[]> {
  const positions = new Map<string, number[]>()
  headers.forEach((header, index) => {
    const label = normalizeInventoryHeaderLabel(header, index)
    const existing = positions.get(label)
    if (existing) existing.push(index)
    else positions.set(label, [index])
  })
  return positions
}

export function findDuplicateInventoryHeaderLabels(headers: string[]): Set<string> {
  const duplicates = new Set<string>()
  for (const [label, indices] of buildHeaderPositionsMap(headers).entries()) {
    if (indices.length > 1) duplicates.add(label)
  }
  return duplicates
}

function trimCell(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function* readCsvRows(rawText: string, delimiter: ',' | ';'): Generator<string[], void> {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  let currentRow: string[] = []
  let currentCell = ''
  let inQuotes = false
  let lineStart = true

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]

    if (lineStart && char === '#') {
      while (index < text.length && text[index] !== '\n') {
        index += 1
      }
      lineStart = true
      continue
    }
    lineStart = false

    if (inQuotes) {
      if (char === '"' && next === '"') {
        currentCell += '"'
        index += 1
      } else if (char === '"') {
        inQuotes = false
      } else {
        currentCell += char
      }
      continue
    }

    if (char === '"') {
      inQuotes = true
      continue
    }

    if (char === delimiter) {
      currentRow.push(currentCell)
      currentCell = ''
      continue
    }

    if (char === '\n') {
      lineStart = true
      currentRow.push(currentCell)
      currentCell = ''
      if (currentRow.some((cell) => cell.trim().length > 0)) {
        yield currentRow
      }
      currentRow = []
      continue
    }

    if (char === '\r') continue
    currentCell += char
  }

  currentRow.push(currentCell)
  if (currentRow.some((cell) => cell.trim().length > 0)) {
    yield currentRow
  }
}

const REQUIRED_IMPORT_COLUMNS = [
  ['warehouseCode', 'warehouseId'],
  ['locationCode', 'locationId'],
  ['sku', 'catalogVariantId'],
  ['quantity'],
] as const

function readCsvDialect(text: string, delimiter: ',' | ';') {
  const rows = readCsvRows(text, delimiter)
  const headers = rows.next().value ?? []
  const mappedColumns = new Set(detectColumnMappings(headers).map((mapping) => mapping.targetField))
  const requiredMappings = REQUIRED_IMPORT_COLUMNS.filter((fields) =>
    fields.some((field) => mappedColumns.has(field)),
  ).length

  const sample: string[][] = []
  for (let index = 0; index < 20; index += 1) {
    const row = rows.next()
    if (row.done) break
    sample.push(row.value)
  }
  const widthMatch = headers.length > 1 && sample.length > 0
    ? sample.filter((row) => row.length === headers.length).length / sample.length
    : 0
  return { headers, rows, sample, requiredMappings, widthMatch }
}

export function parseCsvText(text: string): { headers: string[]; rows: string[][] } {
  const comma = readCsvDialect(text, ',')
  const semicolon = readCsvDialect(text, ';')
  const useSemicolon = semicolon.requiredMappings > comma.requiredMappings ||
    (semicolon.requiredMappings === comma.requiredMappings && semicolon.widthMatch > comma.widthMatch)
  const { headers, rows, sample } = useSemicolon ? semicolon : comma
  return {
    headers: headers.map((header, index) => normalizeInventoryHeaderLabel(header, index)),
    rows: [...sample, ...rows],
  }
}

export type InventoryImportMappingConflictReason =
  | 'ambiguous_header'
  | 'duplicate_column_index'
  | 'invalid_column_index'
  | 'header_mismatch'
  | 'duplicate_target_field'

export type InventoryImportMappingConflict = {
  csvColumn: string
  targetField: keyof InventoryImportRawRow | null
  columnIndices: number[]
  positions: number[]
  reason: InventoryImportMappingConflictReason
}

export class InventoryImportMappingError extends Error {
  readonly conflicts: InventoryImportMappingConflict[]

  constructor(message: string, conflicts: InventoryImportMappingConflict[]) {
    super(message)
    this.name = 'InventoryImportMappingError'
    this.conflicts = conflicts
  }
}

function formatConflictMessage(conflict: InventoryImportMappingConflict, headers: string[]): string {
  const positions = conflict.positions.map(String).join(', ')
  if (conflict.reason === 'ambiguous_header') {
    return `Ambiguous CSV column mapping for "${conflict.csvColumn}" (columns ${positions}). Select a specific column position before importing.`
  }
  if (conflict.reason === 'duplicate_column_index') {
    const idx = conflict.columnIndices[0]
    const label = idx !== undefined && Number.isInteger(idx) && idx >= 0 && idx < headers.length ? headers[idx] : conflict.csvColumn
    return `Column ${conflict.positions[0]} ("${label}") is mapped more than once. Keep a single mapping per source column.`
  }
  if (conflict.reason === 'header_mismatch') {
    const idx = conflict.columnIndices[0]
    const actual = idx !== undefined && Number.isInteger(idx) && idx >= 0 && idx < headers.length ? headers[idx] : ''
    return `Column ${conflict.positions[0]} has header "${actual}" instead of "${conflict.csvColumn}". Select the column position again before importing.`
  }
  if (conflict.reason === 'duplicate_target_field') {
    return `Multiple CSV columns map to "${conflict.targetField ?? conflict.csvColumn}" (columns ${positions}). Keep only one column mapped to each target field before importing.`
  }
  if (conflict.positions.length === 0) {
    return `Blank column mapping for "${conflict.csvColumn}" requires an explicit column position before importing.`
  }
  return `Invalid column position ${positions} for "${conflict.csvColumn}". Select a valid column position before importing.`
}

function resolveColumnMap(
  headers: string[],
  mappings?: DetectedColumnMapping[],
): Array<keyof InventoryImportRawRow | null> {
  const normalizedHeaders = headers.map((header, index) => normalizeInventoryHeaderLabel(header, index))
  const positionsByHeader = buildHeaderPositionsMap(normalizedHeaders)
  const resolvedByIndex = new Map<number, keyof InventoryImportRawRow | null>()
  const explicitlyMappedTargets = new Set<keyof InventoryImportRawRow>()
  const conflicts: InventoryImportMappingConflict[] = []

  if (mappings) {
    for (const mapping of mappings) {
      const target = mapping.status === 'skipped' || mapping.targetField === null ? null : mapping.targetField
      if (typeof mapping.columnIndex === 'number') {
        const index = mapping.columnIndex
        if (!Number.isInteger(index) || index < 0 || index >= normalizedHeaders.length) {
          conflicts.push({
            csvColumn: mapping.csvColumn,
            targetField: target,
            columnIndices: [index],
            positions: [index + 1],
            reason: 'invalid_column_index',
          })
          continue
        }

        const expectedLabel = normalizeInventoryHeaderLabel(mapping.csvColumn, index)
        if (normalizedHeaders[index] !== expectedLabel) {
          conflicts.push({
            csvColumn: mapping.csvColumn,
            targetField: target,
            columnIndices: [index],
            positions: [index + 1],
            reason: 'header_mismatch',
          })
          continue
        }

        if (resolvedByIndex.has(index)) {
          conflicts.push({
            csvColumn: mapping.csvColumn,
            targetField: target,
            columnIndices: [index],
            positions: [index + 1],
            reason: 'duplicate_column_index',
          })
          continue
        }

        resolvedByIndex.set(index, target)
        if (target) explicitlyMappedTargets.add(target)
        continue
      }

      const label = mapping.csvColumn.trim()
      if (label.length === 0) {
        const blankIndices = normalizedHeaders
          .map((header, index) => (header === `Column ${index + 1}` ? index : -1))
          .filter((index) => index >= 0)
        conflicts.push({
          csvColumn: mapping.csvColumn,
          targetField: target,
          columnIndices: blankIndices,
          positions: blankIndices.map((index) => index + 1),
          reason: blankIndices.length > 0 ? 'ambiguous_header' : 'invalid_column_index',
        })
        continue
      }
      const matches = positionsByHeader.get(label) ?? []
      if (matches.length > 1) {
        conflicts.push({
          csvColumn: mapping.csvColumn,
          targetField: target,
          columnIndices: matches,
          positions: matches.map((index) => index + 1),
          reason: 'ambiguous_header',
        })
        continue
      }
      if (matches.length === 1) {
        const index = matches[0]
        if (resolvedByIndex.has(index)) {
          conflicts.push({
            csvColumn: mapping.csvColumn,
            targetField: target,
            columnIndices: [index],
            positions: [index + 1],
            reason: 'duplicate_column_index',
          })
          continue
        }
        resolvedByIndex.set(index, target)
        if (target) explicitlyMappedTargets.add(target)
      }
    }
  }

  const columnMap = normalizedHeaders.map((header, index) => {
    if (resolvedByIndex.has(index)) return resolvedByIndex.get(index) ?? null
    const aliasTarget = HEADER_ALIASES[normalizeHeader(header)] ?? null
    // Do not let an unmentioned alias column overwrite a target that the caller explicitly mapped by position.
    if (aliasTarget && explicitlyMappedTargets.has(aliasTarget)) return null
    return aliasTarget
  })

  const indicesByTarget = new Map<keyof InventoryImportRawRow, number[]>()
  columnMap.forEach((target, index) => {
    if (!target) return
    const existing = indicesByTarget.get(target)
    if (existing) existing.push(index)
    else indicesByTarget.set(target, [index])
  })

  for (const [targetField, columnIndices] of indicesByTarget.entries()) {
    if (columnIndices.length > 1) {
      conflicts.push({
        csvColumn: normalizedHeaders[columnIndices[0]],
        targetField,
        columnIndices,
        positions: columnIndices.map((index) => index + 1),
        reason: 'duplicate_target_field',
      })
    }
  }

  if (conflicts.length > 0) {
    throw new InventoryImportMappingError(
      conflicts.map((conflict) => formatConflictMessage(conflict, normalizedHeaders)).join(' '),
      conflicts,
    )
  }

  return columnMap
}

function projectRowsWithColumnMap(
  rows: string[][],
  columnMap: Array<keyof InventoryImportRawRow | null>,
): InventoryImportRawRow[] {
  return rows.map((cells) => {
    const mapped: InventoryImportRawRow = {}
    for (let index = 0; index < columnMap.length; index += 1) {
      const key = columnMap[index]
      if (!key) continue
      const value = trimCell(cells[index])
      if (value !== undefined) mapped[key] = value
    }
    return mapped
  })
}

export function mapCsvRowsToImportRawRows(
  headers: string[],
  rows: string[][],
): InventoryImportRawRow[] {
  const columnMap = resolveColumnMap(headers)
  return projectRowsWithColumnMap(rows, columnMap)
}

export function mapCsvRowsWithMappings(
  headers: string[],
  rows: string[][],
  mappings: DetectedColumnMapping[],
): InventoryImportRawRow[] {
  const columnMap = resolveColumnMap(headers, mappings)
  return projectRowsWithColumnMap(rows, columnMap)
}

export function parseInventoryImportCsv(text: string): InventoryImportRawRow[] {
  const parsed = parseCsvText(text)
  if (parsed.headers.length === 0) return []
  return mapCsvRowsToImportRawRows(parsed.headers, parsed.rows)
}

export function buildInventoryImportTemplateCsv(): string {
  const headers = INVENTORY_IMPORT_TEMPLATE_HEADERS.join(',')
  const sampleRow = 'WH-MAIN,BIN-A01,SKU-001,10,,'
  const docRows = [
    '# Column reference:',
    '# warehouse_code   [REQUIRED] Code of the warehouse (e.g. WH-MAIN)',
    '# location_code    [REQUIRED] Storage location code within the warehouse (e.g. BIN-A01)',
    '# sku              [REQUIRED] Product variant SKU',
    '# quantity         [REQUIRED] Quantity to add to existing on-hand stock (positive integer). If "Reconcile to exact balance" is enabled during import, quantity is treated as the absolute target balance instead.',
    '# lot_number       [optional] Lot or batch identifier (leave blank if not tracked)',
    '# serial_number    [optional] Serial number (leave blank for non-serialised items)',
    '# Lines starting with # are comments and are ignored when uploading.',
  ]
  return [headers, sampleRow, ...docRows].join('\n') + '\n'
}

export type ColumnMappingStatus = 'mapped' | 'skipped'

export type DetectedColumnMapping = {
  csvColumn: string
  columnIndex?: number
  targetField: keyof InventoryImportRawRow | null
  status: ColumnMappingStatus
}

export function detectColumnMappings(headers: string[]): DetectedColumnMapping[] {
  return headers.map((csvColumn, columnIndex) => {
    const displayLabel = normalizeInventoryHeaderLabel(csvColumn, columnIndex)
    const targetField = HEADER_ALIASES[normalizeHeader(displayLabel)] ?? null
    return {
      csvColumn: displayLabel,
      columnIndex,
      targetField,
      status: targetField ? 'mapped' : 'skipped',
    }
  })
}

export function countMappedColumns(mappings: DetectedColumnMapping[]): number {
  return mappings.filter((mapping) => mapping.status === 'mapped').length
}
