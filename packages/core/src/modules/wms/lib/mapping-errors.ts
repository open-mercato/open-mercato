import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { InventoryImportMappingConflict } from './inventoryImportCsv'

const messages = {
  ambiguous_header: 'Ambiguous column mapping for "{field}" (columns {positions}). Select a specific column position before importing.',
  duplicate_column_index: 'Column {positions} ("{field}") is mapped more than once. Keep a single mapping per source column.',
  invalid_column_index: 'Invalid column position {positions} for "{field}". Select a valid column position before importing.',
  header_mismatch: 'The header at column {positions} no longer matches "{field}". Select the column position again before importing.',
  duplicate_target_field: 'Multiple CSV columns map to "{target}" (columns {positions}). Keep only one column mapped to each target field before importing.',
  blank_column: 'Blank column mapping requires an explicit column position before importing.',
}

export function translateMappingConflicts(conflicts: InventoryImportMappingConflict[], translate: TranslateWithFallbackFn): string {
  return conflicts.map((conflict) => {
    const reason = conflict.reason === 'invalid_column_index' && conflict.positions.length === 0
      ? 'blank_column'
      : conflict.reason
    return translate(`wms.errors.mapping.${reason}`, messages[reason], {
      field: conflict.csvColumn,
      target: conflict.targetField ?? conflict.csvColumn,
      positions: conflict.positions.join(', '),
    })
  }).join(' ')
}
