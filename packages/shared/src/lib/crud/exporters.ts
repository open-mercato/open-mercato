export type CrudExportFormat = 'csv' | 'json' | 'xml' | 'markdown'

export type CrudExportColumn = {
  field: string
  header: string
}

export type PreparedExport = {
  columns: CrudExportColumn[]
  rows: Array<Record<string, unknown>>
}

export type SerializedExport = {
  body: string
  contentType: string
  fileExtension: string
}

export type CsvExportOptions = {
  delimiter?: ',' | ';'
  utf8Bom?: boolean
}

const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const XML_CONTENT_TYPE = 'application/xml; charset=utf-8'
const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'

function normalizeValue(value: unknown): string {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'object') {
    if (Array.isArray(value)) return value.map((v) => normalizeValue(v)).filter(Boolean).join(', ')
    return JSON.stringify(value)
  }
  return String(value)
}

function escapeCsv(value: string): string {
  if (/[",;\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function neutralizeSpreadsheetFormula(value: string): string {
  const neutralized = value.replace(/([;\t\r\n][ "\f\v]*)(?=[=+\-@])/g, "$1'")
  if (/^(?:[\t\r\n]|[ "\f\v]*[=+\-@])/.test(neutralized)) {
    return `'${neutralized}`
  }
  return neutralized
}

function normalizeCsvValue(value: unknown): string {
  const normalized = normalizeValue(value)
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return normalized
  }
  return neutralizeSpreadsheetFormula(normalized)
}

export function formatCsvCell(value: unknown): string {
  return escapeCsv(normalizeCsvValue(value))
}

function escapeMarkdown(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br />')
  return escaped || ' '
}

function escapeXmlTag(tag: string, fallbackIndex: number): string {
  const sanitized = tag.replace(/[^A-Za-z0-9_:-]/g, '_')
  const normalized = sanitized.length > 0 ? sanitized : `field_${fallbackIndex}`
  if (/^[^A-Za-z_]/.test(normalized)) {
    return `f_${normalized}`
  }
  return normalized
}

function escapeXmlValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function isCustomExportField(field: string): boolean {
  return /^cf[:_]/i.test(field)
}

export function disambiguateExportColumns(columns: CrudExportColumn[]): CrudExportColumn[] {
  if (columns.length <= 1) return columns
  const counts = new Map<string, number>()
  const hasNonCustomForHeader = new Set<string>()
  for (const col of columns) {
    counts.set(col.header, (counts.get(col.header) ?? 0) + 1)
    if (!isCustomExportField(col.field)) {
      hasNonCustomForHeader.add(col.header)
    }
  }
  const hasCollision = Array.from(counts.values()).some((count) => count > 1)
  if (!hasCollision) return columns

  const usedHeaders = new Set<string>()
  const nativeKept = new Set<string>()
  const result = columns.map((col) => ({ ...col }))

  // First pass: preserve bare headers for unique columns and for the first non-custom
  // column in any colliding group (even when a sparse custom column appeared first).
  for (let i = 0; i < result.length; i += 1) {
    const col = result[i]
    const total = counts.get(col.header) ?? 1
    if (total === 1) {
      usedHeaders.add(col.header)
      continue
    }
    if (!isCustomExportField(col.field) && !nativeKept.has(col.header)) {
      nativeKept.add(col.header)
      usedHeaders.add(col.header)
    }
  }

  // Second pass: disambiguate every remaining colliding column deterministically.
  for (let i = 0; i < result.length; i += 1) {
    const col = result[i]
    const total = counts.get(col.header) ?? 1
    if (total === 1) continue
    if (!isCustomExportField(col.field) && nativeKept.has(col.header)) {
      // Keep the first non-custom column's bare header untouched; disambiguate any second one.
      const firstNativeIndex = result.findIndex(
        (candidate) => candidate.header === col.header && !isCustomExportField(candidate.field),
      )
      if (firstNativeIndex === i) continue
    }
    const baseHeader = col.header
    // If all colliding columns are custom fields and none kept the bare header, keep the first?
    // No — when custom fields collide with each other (or with a native field), qualifying by
    // the stable source field key makes every value unambiguously recoverable.
    let candidate = col.field && col.field !== baseHeader ? `${baseHeader} (${col.field})` : `${baseHeader} (${i + 1})`
    if (usedHeaders.has(candidate)) {
      let suffix = 2
      while (usedHeaders.has(`${candidate} #${suffix}`)) {
        suffix += 1
      }
      candidate = `${candidate} #${suffix}`
    }
    usedHeaders.add(candidate)
    col.header = candidate
  }

  return result
}

function resolveUniqueXmlTags(columns: CrudExportColumn[]): string[] {
  const used = new Set<string>()
  return columns.map((column, index) => {
    const base = escapeXmlTag(column.field || column.header, index)
    if (!used.has(base)) {
      used.add(base)
      return base
    }
    let suffix = 2
    while (used.has(`${base}_${suffix}`)) {
      suffix += 1
    }
    const unique = `${base}_${suffix}`
    used.add(unique)
    return unique
  })
}

function serializeCsv(prepared: PreparedExport, options?: CsvExportOptions): SerializedExport {
  const delimiter = options?.delimiter ?? ','
  const columns = disambiguateExportColumns(prepared.columns)
  const headers = columns.map((col) => escapeCsv(neutralizeSpreadsheetFormula(col.header)))
  const lines = [headers.join(delimiter)]
  for (const row of prepared.rows) {
    const values = columns.map((col) => formatCsvCell(row[col.field]))
    lines.push(values.join(delimiter))
  }
  return {
    body: `${options?.utf8Bom ? '\uFEFF' : ''}${lines.join('\n')}`,
    contentType: CSV_CONTENT_TYPE,
    fileExtension: 'csv',
  }
}

function serializeJson(prepared: PreparedExport): SerializedExport {
  const columns = disambiguateExportColumns(prepared.columns)
  // For JSON we return objects keyed by unique exported headers
  const payload = prepared.rows.map((row) => {
    const obj: Record<string, unknown> = {}
    for (const column of columns) {
      obj[column.header] = row[column.field]
    }
    return obj
  })
  return {
    body: JSON.stringify(payload, null, 2),
    contentType: JSON_CONTENT_TYPE,
    fileExtension: 'json',
  }
}

function serializeXml(prepared: PreparedExport): SerializedExport {
  const columns = disambiguateExportColumns(prepared.columns)
  const tags = resolveUniqueXmlTags(columns)
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<records>']
  for (const row of prepared.rows) {
    lines.push('  <record>')
    columns.forEach((column, index) => {
      const tag = tags[index]
      const value = escapeXmlValue(normalizeValue(row[column.field]))
      lines.push(`    <${tag}>${value}</${tag}>`)
    })
    lines.push('  </record>')
  }
  lines.push('</records>')
  return {
    body: lines.join('\n'),
    contentType: XML_CONTENT_TYPE,
    fileExtension: 'xml',
  }
}

function serializeMarkdown(prepared: PreparedExport): SerializedExport {
  const columns = disambiguateExportColumns(prepared.columns)
  const headers = columns.map((col) => escapeMarkdown(col.header))
  const headerLine = `| ${headers.join(' | ')} |`
  const dividerLine = `| ${columns.map(() => '---').join(' | ')} |`
  const rows = prepared.rows.map((row) => {
    const cells = columns.map((col) => escapeMarkdown(normalizeValue(row[col.field])))
    return `| ${cells.join(' | ')} |`
  })
  const body = [headerLine, dividerLine, ...rows].join('\n')
  return {
    body,
    contentType: MARKDOWN_CONTENT_TYPE,
    fileExtension: 'md',
  }
}

export function serializeExport(prepared: PreparedExport, format: CrudExportFormat, options?: CsvExportOptions): SerializedExport {
  switch (format) {
    case 'csv':
      return serializeCsv(prepared, options)
    case 'json':
      return serializeJson(prepared)
    case 'xml':
      return serializeXml(prepared)
    case 'markdown':
      return serializeMarkdown(prepared)
    default:
      return serializeJson(prepared)
  }
}

export function normalizeExportFormat(raw: unknown): CrudExportFormat | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const value = raw.toLowerCase()
  if (value === 'csv') return 'csv'
  if (value === 'json' || value === 'application/json') return 'json'
  if (value === 'xml' || value === 'application/xml') return 'xml'
  if (value === 'markdown' || value === 'md' || value === 'text/markdown') return 'markdown'
  return null
}

export function defaultExportFilename(base: string | undefined | null, format: CrudExportFormat): string {
  const safeBase = (base && base.trim().length > 0 ? base.trim() : 'export')
    .replace(/[^a-z0-9_\-]/gi, '_')
  const suffix = format === 'markdown' ? 'md' : format
  return `${safeBase}.${suffix}`
}

export function toHeaderLabel(key: string): string {
  const withoutPrefix = key.replace(/^cf[:_\-\s]+/i, '')
  const normalized = withoutPrefix.replace(/[_\-\s]+/g, ' ').trim()
  if (!normalized) return 'Field'
  return normalized.replace(/\b\w/g, (char) => char.toUpperCase())
}

export function ensureColumns(rows: Array<Record<string, unknown>>, hint?: CrudExportColumn[]): CrudExportColumn[] {
  if (hint && hint.length > 0) return disambiguateExportColumns(hint)
  const used = new Map<string, string>()
  rows.forEach((row) => {
    Object.keys(row || {}).forEach((key) => {
      if (!used.has(key)) used.set(key, key)
    })
  })
  if (used.size === 0) return [{ field: 'id', header: 'ID' }]
  return disambiguateExportColumns(
    Array.from(used.keys()).map((key) => ({
      field: key,
      header: toHeaderLabel(key),
    })),
  )
}
