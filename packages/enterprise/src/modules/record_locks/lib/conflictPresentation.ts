import {
  humanizeField,
  normalizeChangeField,
  type ChangedFieldsTableProps,
} from '@open-mercato/core/modules/audit_logs/lib/display-helpers'
import {
  normalizeChangedField,
  resolveChangedFieldLabel,
  translateChangedField,
} from '@open-mercato/core/modules/sales/lib/frontend/documentHistoryFields'
import { formatRecurrenceConflictValue } from '@open-mercato/core/modules/sales/lib/recurrenceLabel'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { RecordLockUiConflict } from './clientLockStore'

function displayScalar(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function summarizeSalesCollection(value: unknown, field: string, t: TranslateFn): unknown {
  if (!Array.isArray(value) || (field !== 'lines' && field !== 'adjustments')) return value
  const entries = value.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const row = entry as Record<string, unknown>
    const label = displayScalar(row.name) || displayScalar(row.label) || displayScalar(row.sku)
      || `#${displayScalar(row.lineNumber) || index + 1}`
    const quantity = displayScalar(row.quantity)
    const amount = field === 'lines'
      ? displayScalar(row.unitPriceGross) || displayScalar(row.unitPriceNet)
      : displayScalar(row.amountGross) || displayScalar(row.amountNet)
    const currency = displayScalar(row.currencyCode)
    const details = [
      quantity ? `${translateChangedField(t, 'quantity')}: ${quantity}` : '',
      amount ? [amount, currency].filter(Boolean).join(' ') : '',
    ].filter(Boolean)
    return [details.length ? `${label} (${details.join(', ')})` : label]
  })
  return entries.join(' · ') || null
}

export function buildConflictChangeRows(
  conflict: RecordLockUiConflict | null | undefined,
  t: TranslateFn,
  locale?: string,
): ChangedFieldsTableProps['changeRows'] {
  const salesDocument = conflict?.resourceKind === 'sales.order' || conflict?.resourceKind === 'sales.quote'
  return (conflict?.changes ?? []).map((change) => {
    const fallbackLabel = humanizeField(normalizeChangeField(change.field).replaceAll('.', ' / '))
    if (salesDocument) {
      const field = normalizeChangedField(change.field)
      if (field === 'recurrence') {
        return {
          field: change.field,
          label: t('sales.recurring.section.dialogTitle', 'Recurring schedule'),
          base: formatRecurrenceConflictValue(change.displayValue, t, locale),
          from: formatRecurrenceConflictValue(change.incomingValue, t, locale),
          to: formatRecurrenceConflictValue(change.mineValue, t, locale),
        }
      }
      return {
        field: change.field,
        label: resolveChangedFieldLabel(t, change.field) ?? fallbackLabel,
        base: summarizeSalesCollection(change.displayValue, field, t),
        from: summarizeSalesCollection(change.incomingValue, field, t),
        to: summarizeSalesCollection(change.mineValue, field, t),
      }
    }
    return {
      field: change.field,
      label: fallbackLabel,
      base: change.displayValue,
      from: change.incomingValue,
      to: change.mineValue,
    }
  })
}
