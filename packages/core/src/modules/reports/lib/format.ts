import type {
  DateGranularity,
  FieldFormat,
  ReportColumnDescriptor,
} from '@open-mercato/shared/modules/reports/dsl'

export type FormatContext = {
  locale: string
  /** IANA timezone used for `datetime` values. Defaults to the runtime zone. */
  timeZone?: string
  /** Translate an i18n key (enum option labels, Yes/No). */
  translate?: (key: string, fallback: string) => string
  /** Row the value belongs to — used to read a per-row currency column. */
  row?: Record<string, unknown>
  /** Override formats from the report's `columnFormats`. */
  override?: FieldFormat
  /** Labels for `fk` values, keyed by raw id. */
  fkLabels?: Readonly<Record<string, string>>
  /** Clock for "current week-year" in week bucket labels. Defaults to now. */
  now?: Date
}

export const NULL_DISPLAY = '—'

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function readPath(row: Record<string, unknown> | undefined, path: string | undefined): unknown {
  if (!row || !path) return undefined
  if (!path.includes('.')) return row[path]
  let cursor: unknown = row
  for (const segment of path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function isNumericString(value: unknown): value is string {
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())
}

type NumberFormatInput = number | string

function formatNumberExact(formatter: Intl.NumberFormat, value: unknown): string | null {
  if (isNumericString(value)) {
    const format = formatter.format as (input: NumberFormatInput) => string
    return format(value.trim())
  }
  const n = toFiniteNumber(value)
  return n === null ? null : formatter.format(n)
}

function numberOptions(format: FieldFormat, defaults: Intl.NumberFormatOptions): Intl.NumberFormatOptions {
  const options: Intl.NumberFormatOptions = { ...defaults }
  if (typeof format.precision === 'number') {
    options.minimumFractionDigits = format.precision
    options.maximumFractionDigits = format.precision
  }
  if (format.compact) {
    options.notation = 'compact'
    if (typeof format.precision !== 'number') {
      options.maximumFractionDigits = 1
      // Intl throws a RangeError when the minimum exceeds the maximum (money defaults to 2).
      if (typeof options.minimumFractionDigits === 'number') options.minimumFractionDigits = Math.min(options.minimumFractionDigits, 1)
    }
  }
  if (format.percent) options.style = 'percent'
  return options
}

function parseDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

function formatDateOnly(value: unknown, locale: string, dateStyle: FieldFormat['dateStyle']): string | null {
  if (typeof value === 'string') {
    const match = DATE_ONLY_RE.exec(value.trim().slice(0, 10))
    if (match) {
      const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
      return new Intl.DateTimeFormat(locale, { dateStyle: dateStyle ?? 'medium', timeZone: 'UTC' }).format(utc)
    }
  }
  const d = parseDate(value)
  if (!d) return null
  return new Intl.DateTimeFormat(locale, { dateStyle: dateStyle ?? 'medium', timeZone: 'UTC' }).format(d)
}

const DAY_MS = 86_400_000

/** ISO 8601 week number and week-year of a UTC calendar day (weeks start on Monday). */
export function isoWeekOf(day: Date): { week: number; year: number } {
  const date = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()))
  const weekday = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - weekday)
  const year = date.getUTCFullYear()
  const firstDay = Date.UTC(year, 0, 1)
  const week = Math.ceil(((date.getTime() - firstDay) / DAY_MS + 1) / 7)
  return { week, year }
}

/**
 * Week bucket label: ISO week number and its Monday–Sunday range, with the
 * week-year when it is not the current one ("W49 (30.11–06.12)",
 * "W49 2025 (01.12–07.12)"). Day / month order follows the locale.
 */
function formatWeekBucket(
  bucketStart: Date,
  locale: string,
  translate: (key: string, fallback: string) => string,
  now: Date,
): string {
  const weekday = bucketStart.getUTCDay() || 7
  const monday = new Date(bucketStart.getTime() - (weekday - 1) * DAY_MS)
  const sunday = new Date(monday.getTime() + 6 * DAY_MS)
  const { week, year } = isoWeekOf(monday)
  const current = isoWeekOf(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())))
  const dayMonth = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', timeZone: 'UTC' })
  const template = year === current.year
    ? translate('reports.format.week', 'W{week} ({from}–{to})')
    : translate('reports.format.weekWithYear', 'W{week} {year} ({from}–{to})')
  return template
    .replace('{week}', String(week).padStart(2, '0'))
    .replace('{year}', String(year))
    .replace('{from}', dayMonth.format(monday))
    .replace('{to}', dayMonth.format(sunday))
}

/**
 * Label of a date bucket (`YYYY-MM-DD` bucket start in the report timezone):
 * "2024", "Q4 2024", "Oct 2024", "W41 (07.10–13.10)" or the day itself.
 */
function formatDateBucket(
  value: unknown,
  granularity: DateGranularity,
  locale: string,
  translate: (key: string, fallback: string) => string,
  now: Date,
): string | null {
  if (typeof value !== 'string') return null
  const match = DATE_ONLY_RE.exec(value.trim().slice(0, 10))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const utc = new Date(Date.UTC(year, month - 1, Number(match[3])))
  switch (granularity) {
    case 'year':
      return String(year)
    case 'quarter':
      return translate('reports.format.quarter', 'Q{quarter} {year}')
        .replace('{quarter}', String(Math.floor((month - 1) / 3) + 1))
        .replace('{year}', String(year))
    case 'month':
      return new Intl.DateTimeFormat(locale, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(utc)
    case 'week':
      return formatWeekBucket(utc, locale, translate, now)
    default:
      return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(utc)
  }
}

function formatDateTime(
  value: unknown,
  locale: string,
  timeZone: string | undefined,
  dateStyle: FieldFormat['dateStyle'],
): string | null {
  const d = parseDate(value)
  if (!d) return null
  const options: Intl.DateTimeFormatOptions = { dateStyle: dateStyle ?? 'medium', timeStyle: 'short' }
  if (timeZone) options.timeZone = timeZone
  try {
    return new Intl.DateTimeFormat(locale, options).format(d)
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: dateStyle ?? 'medium', timeStyle: 'short' }).format(d)
  }
}

const LOWER_SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/

/**
 * Display text of an enum value with no label from any source (spec
 * 2026-12-12 D-3): lower snake case reads as a sentence (`in_fulfillment` →
 * `In fulfillment`); anything else (`USD`, `PL-01`, mixed case) is unchanged.
 */
export function humanizeEnumValue(raw: string): string {
  if (!LOWER_SNAKE_CASE.test(raw)) return raw
  const spaced = raw.replace(/_/g, ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function enumLabel(value: unknown, column: ReportColumnDescriptor, ctx: FormatContext): string {
  const raw = String(value)
  // Dictionary labels resolved at run time (`resolveEnumLabels`), carried in `fkLabels`.
  const resolved = ctx.fkLabels?.[`enum:${column.key}:${raw}`]
  if (resolved) return resolved
  for (const option of column.options ?? []) {
    if (typeof option === 'object' && option !== null) {
      if (String(option.value) === raw && option.labelKey && ctx.translate) {
        return ctx.translate(option.labelKey, raw)
      }
    }
  }
  return humanizeEnumValue(raw)
}

function resolveCurrency(column: ReportColumnDescriptor, row: Record<string, unknown> | undefined): string | null {
  const fromRow = readPath(row, column.currencyField)
  if (typeof fromRow === 'string' && /^[A-Za-z]{3}$/.test(fromRow)) return fromRow.toUpperCase()
  if (column.currency && /^[A-Za-z]{3}$/.test(column.currency)) return column.currency.toUpperCase()
  return null
}

function formatMoney(value: unknown, column: ReportColumnDescriptor, ctx: FormatContext, format: FieldFormat): string | null {
  const currency = resolveCurrency(column, ctx.row)
  if (!currency) {
    return formatNumberExact(
      new Intl.NumberFormat(ctx.locale, numberOptions(format, { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
      value,
    )
  }
  let formatter: Intl.NumberFormat
  try {
    formatter = new Intl.NumberFormat(ctx.locale, numberOptions(format, { style: 'currency', currency }))
  } catch {
    formatter = new Intl.NumberFormat(ctx.locale, numberOptions(format, { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
  }
  return formatNumberExact(formatter, value)
}

/**
 * The single display formatter for report values. Used by the result table,
 * pivot cells, chart axes / tooltips / legends, dashboard tiles, embeds and
 * the Markdown / email output. Exports (CSV / JSON / XLSX) keep raw values.
 */
export function formatReportValue(
  value: unknown,
  column: ReportColumnDescriptor | undefined,
  ctx: FormatContext,
): string {
  if (value === null || value === undefined || value === '') return NULL_DISPLAY
  const format: FieldFormat = { ...(column?.format ?? {}), ...(ctx.override ?? {}) }
  const kind = column?.kind
  const translate = ctx.translate ?? ((_key: string, fallback: string) => fallback)
  if (column?.granularity && (kind === 'date' || kind === 'datetime')) {
    const bucket = formatDateBucket(value, column.granularity, ctx.locale, translate, ctx.now ?? new Date())
    if (bucket !== null) return bucket
  }
  switch (kind) {
    case 'boolean': {
      const truthy = value === true || value === 'true' || value === 1 || value === '1'
      return truthy ? translate('reports.format.yes', 'Yes') : translate('reports.format.no', 'No')
    }
    case 'date':
      return formatDateOnly(value, ctx.locale, format.dateStyle) ?? String(value)
    case 'datetime':
      return formatDateTime(value, ctx.locale, ctx.timeZone, format.dateStyle) ?? String(value)
    case 'integer':
      return (
        formatNumberExact(new Intl.NumberFormat(ctx.locale, numberOptions(format, { maximumFractionDigits: 0 })), value) ??
        String(value)
      )
    case 'float':
    case 'pivot_cell':
      return (
        formatNumberExact(
          new Intl.NumberFormat(ctx.locale, numberOptions(format, { minimumFractionDigits: 2, maximumFractionDigits: 2 })),
          value,
        ) ?? String(value)
      )
    case 'money':
      return formatMoney(value, column as ReportColumnDescriptor, ctx, format) ?? String(value)
    case 'enum':
      return enumLabel(value, column as ReportColumnDescriptor, ctx)
    case 'fk': {
      const label = ctx.fkLabels?.[String(value)]
      return label ?? String(value)
    }
    case 'json':
      return typeof value === 'object' ? JSON.stringify(value) : String(value)
    default:
      if (typeof value === 'boolean') {
        return value ? translate('reports.format.yes', 'Yes') : translate('reports.format.no', 'No')
      }
      if (typeof value === 'number') {
        return new Intl.NumberFormat(ctx.locale, numberOptions(format, { maximumFractionDigits: 2 })).format(value)
      }
      if (typeof value === 'object') return JSON.stringify(value)
      return String(value)
  }
}

/** Find a column descriptor by output key. */
export function findColumn(
  columns: readonly ReportColumnDescriptor[] | undefined,
  key: string,
): ReportColumnDescriptor | undefined {
  return columns?.find((c) => c.key === key)
}

/** `created_at` / `customer.name` to "Created At" / "Customer Name". */
export function humanizeHeader(key: string): string {
  const cleaned = key.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return key
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase())
}

type HeaderTranslate = (key: string, fallback: string) => string

/**
 * Header of a result column, the same on screen, in exports and in the PDF: the column's
 * label key, then its author label, then "AGGREGATION · Field" for a measure without an
 * alias, then the humanized key.
 */
export function columnHeaderLabel(key: string, column: ReportColumnDescriptor | undefined, translate: HeaderTranslate): string {
  if (column?.labelKey) return translate(column.labelKey, column.label ?? humanizeHeader(key))
  if (column?.label) return column.label
  if (column?.aggregation && column.sourceLabelKey) {
    const aggregation = translate(`reports.detail.aggregation.${column.aggregation}`, column.aggregation.toUpperCase().replace('_', ' '))
    return `${aggregation} · ${translate(column.sourceLabelKey, humanizeHeader(column.sourceField ?? key))}`
  }
  return humanizeHeader(key)
}

/**
 * Text for the empty group-key cell of a ROLLUP row (`_level`: -1 grand total, n > 0 the
 * subtotal of the first n keys), so an exported total row says what it is. Null otherwise.
 */
export function rollupCellLabel(
  row: Record<string, unknown>,
  groupKeys: readonly string[],
  key: string,
  translate: HeaderTranslate,
): string | null {
  const level = row._level
  if (typeof level !== 'number' || level === 0 || !groupKeys.length) return null
  const current = row[key]
  if (current !== null && current !== undefined && current !== '') return null
  if (level === -1) return key === groupKeys[0] ? translate('reports.authoring.result.grandTotal', 'Grand total') : null
  return key === groupKeys[level] ? translate('reports.authoring.result.subtotal', 'Subtotal') : null
}
