export type ChangeRow = {
  field: string
  label?: string
  from: unknown
  to: unknown
}

export type ChangeFieldTranslateFn = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export type ChangeFieldValueFormatter = (
  value: unknown,
  translate: ChangeFieldTranslateFn,
  locale?: string,
) => unknown

const CHANGE_FIELD_FORMATTERS_KEY = '__openMercatoChangeFieldValueFormatters'

function getChangeFieldFormatters(): Map<string, ChangeFieldValueFormatter> {
  const store = globalThis as typeof globalThis & {
    [CHANGE_FIELD_FORMATTERS_KEY]?: Map<string, ChangeFieldValueFormatter>
  }
  if (!store[CHANGE_FIELD_FORMATTERS_KEY]) {
    store[CHANGE_FIELD_FORMATTERS_KEY] = new Map()
  }
  return store[CHANGE_FIELD_FORMATTERS_KEY]
}

function normalizeFormatterFieldKey(field: string): string {
  const parts = field.split('.')
  const base = parts.length === 2 ? parts[1] : field
  if (base.startsWith('cf_') || base.startsWith('cf:')) return base.slice(3)
  return base
}

export function registerChangeFieldValueFormatter(
  field: string,
  formatter: ChangeFieldValueFormatter,
): void {
  getChangeFieldFormatters().set(normalizeFormatterFieldKey(field), formatter)
}

export function formatChangeFieldValue(
  field: string,
  value: unknown,
  translate: ChangeFieldTranslateFn,
  locale?: string,
): unknown {
  const formatter = getChangeFieldFormatters().get(normalizeFormatterFieldKey(field))
  return formatter ? formatter(value, translate, locale) : value
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readPathValue(source: unknown, field: string): unknown {
  if (!isRecord(source)) return undefined

  return field.split('.').reduce<unknown>((current, segment) => {
    if (!isRecord(current)) return undefined
    return current[segment]
  }, source)
}

function normalizeChangeRow(field: string, value: unknown, snapshotBefore: unknown): ChangeRow {
  const beforeValue = readPathValue(snapshotBefore, field)

  if (isRecord(value) && ('from' in value || 'to' in value || 'old' in value || 'new' in value)) {
    return {
      field,
      from: value.from ?? value.old ?? beforeValue,
      to: value.to ?? value.new ?? null,
    }
  }

  return {
    field,
    from: beforeValue,
    to: value,
  }
}

export function extractChangeRows(
  changes: Record<string, unknown> | null | undefined,
  snapshotBefore: unknown,
): ChangeRow[] {
  if (!isRecord(changes)) return []

  return Object.entries(changes)
    .map(([field, value]) => normalizeChangeRow(field, value, snapshotBefore))
    .sort((left, right) => left.field.localeCompare(right.field))
}
