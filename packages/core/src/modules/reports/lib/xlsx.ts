import { cellTone, CONDITIONAL_FORMAT_TONES, TONE_FILE_COLORS } from './conditional-format'
import type { ConditionalFormat, ConditionalFormatTone } from '@open-mercato/shared/modules/reports/dsl'
import { createDeflateRaw, deflateRawSync, type DeflateRaw } from 'node:zlib'
import { zoneOffset } from './relative-dates'

/**
 * Dependency-free XLSX (Office Open XML spreadsheet) writer.
 *
 * Writes typed cells — numbers stay numbers, dates are real date serials
 * with a date number format, booleans are booleans — so spreadsheets can
 * still compute over exported report data. Parts are DEFLATE-compressed.
 * The header row is bold, frozen and carries an auto filter. Above
 * `XLSX_MAX_DATA_ROWS` rows a new sheet is started (`Data (2)`, …).
 *
 * `buildXlsx` serializes an in-memory result; `createXlsxStreamWriter`
 * accepts rows page by page and keeps only the compressed sheet bytes in
 * memory (background exports of large flat lists).
 */

export type XlsxCellKind = 'string' | 'number' | 'money' | 'date' | 'datetime' | 'boolean'

export type XlsxColumn = {
  key: string
  header: string
  kind: XlsxCellKind
  /** Fraction digits for numeric columns. */
  precision?: number
  /** Conditional formatting: matching cells get the rule's tone as a cell fill. */
  conditionalFormat?: ConditionalFormat
  /**
   * IANA zone for `datetime` cells: Excel serials have no zone, so the serial
   * carries the wall-clock time in this zone (the export's time zone).
   */
  timeZone?: string
}

export type XlsxSheetInput = {
  sheetName?: string
  columns: readonly XlsxColumn[]
  rows: ReadonlyArray<Record<string, unknown>>
  /** Data rows per sheet before a new sheet starts (default `XLSX_MAX_DATA_ROWS`). */
  maxRowsPerSheet?: number
  /**
   * Vertical merges (grouped Details): the cells of `keys` columns are merged
   * from a row down across the following rows for which `continues` is true.
   */
  mergeDown?: XlsxMergeDown
}

export type XlsxMergeDown = {
  keys: readonly string[]
  continues: (row: Record<string, unknown>) => boolean
}

type MergeTracker = {
  row(rowNumber: number, row: Record<string, unknown>): void
  /** `<mergeCells>` for the runs closed so far (and the open one), reset for the next sheet. */
  take(): string
}

function createMergeTracker(columns: readonly XlsxColumn[], spec: XlsxMergeDown | undefined): MergeTracker {
  const letters = spec ? columns.flatMap((column, index) => (spec.keys.includes(column.key) ? [columnLetter(index)] : [])) : []
  let anchor: number | null = null
  let last = 0
  let refs: string[] = []
  const close = () => {
    if (anchor !== null && last > anchor) for (const letter of letters) refs.push(`${letter}${anchor}:${letter}${last}`)
    anchor = null
  }
  return {
    row(rowNumber, row) {
      if (!spec || !letters.length) return
      if (spec.continues(row)) {
        if (anchor !== null) last = rowNumber
        return
      }
      close()
      anchor = rowNumber
      last = rowNumber
    },
    take() {
      close()
      const out = refs
      refs = []
      if (!out.length) return ''
      return `<mergeCells count="${out.length}">${out.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    },
  }
}

/** Excel's row limit (1 048 576) minus the header row. */
export const XLSX_MAX_DATA_ROWS = 1_048_575

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** Incremental CRC-32: start with `0xffffffff`, finish with `crc32Final`. */
export function crc32Update(state: number, buffer: Uint8Array): number {
  let crc = state
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return crc >>> 0
}

export function crc32Final(state: number): number {
  return (state ^ 0xffffffff) >>> 0
}

export function crc32(buffer: Uint8Array): number {
  return crc32Final(crc32Update(0xffffffff, buffer))
}

/** One zip member. `data` is the stored payload (deflated when `method` is 8). */
export type ZipMember = {
  name: string
  data: Buffer | readonly Buffer[]
  method: 0 | 8
  crc: number
  uncompressedSize: number
}

function memberSize(data: ZipMember['data']): number {
  return Buffer.isBuffer(data) ? data.length : data.reduce((sum, part) => sum + part.length, 0)
}

/** Assemble a zip archive from already prepared members. */
export function assembleZip(members: readonly ZipMember[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const member of members) {
    const name = Buffer.from(member.name, 'utf8')
    const compressedSize = memberSize(member.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(member.method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(member.crc, 14)
    local.writeUInt32LE(compressedSize, 18)
    local.writeUInt32LE(member.uncompressedSize, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name)
    if (Buffer.isBuffer(member.data)) localParts.push(member.data)
    else localParts.push(...member.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(member.method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(member.crc, 16)
    central.writeUInt32LE(compressedSize, 20)
    central.writeUInt32LE(member.uncompressedSize, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + compressedSize
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(members.length, 8)
  end.writeUInt16LE(members.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, ...centralParts, end])
}

function deflatedMember(name: string, text: string): ZipMember {
  const raw = Buffer.from(text, 'utf8')
  return { name, data: deflateRawSync(raw), method: 8, crc: crc32(raw), uncompressedSize: raw.length }
}

/** Build a STORED (uncompressed) zip archive. */
export function buildStoredZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  return assembleZip(entries.map((entry) => ({
    name: entry.name,
    data: entry.data,
    method: 0,
    crc: crc32(entry.data),
    uncompressedSize: entry.data.length,
  })))
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
}

export function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)

/** Excel date serial (days since 1899-12-30, fractional for time). */
export function toExcelSerial(date: Date): number {
  return (date.getTime() - EXCEL_EPOCH_MS) / 86_400_000
}

function toNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  if (typeof value === 'string' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value.trim())) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** `date` shifted so its UTC fields read as the wall-clock time in `timeZone` (unknown zone: unchanged). */
function toWallClockDate(date: Date, timeZone: string | undefined): Date {
  if (!timeZone || timeZone === 'UTC') return date
  try {
    return new Date(date.getTime() + zoneOffset(date.getTime(), timeZone))
  } catch {
    return date
  }
}

function parseDateValue(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' && value.length > 0) {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (dateOnly) return new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])))
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

const MAX_PRECISION = 6

/** Style index per kind — matches the `cellXfs` order in styles.xml. */
const STYLE = { general: 0, integer: 1, decimal: 2, date: 3, datetime: 4, header: 5, precisionBase: 6 } as const
const BASE_STYLE_COUNT = STYLE.precisionBase + MAX_PRECISION + 1

/** Base style repeated once per conditional-format tone (tone fill + font). */
function tonedStyle(base: number, tone: ConditionalFormatTone | null): number {
  if (!tone) return base
  return BASE_STYLE_COUNT * (CONDITIONAL_FORMAT_TONES.indexOf(tone) + 1) + base
}

function precisionStyle(precision: number): number {
  return STYLE.precisionBase + Math.min(MAX_PRECISION, Math.max(0, Math.floor(precision)))
}

function numberStyle(column: XlsxColumn): number {
  if (typeof column.precision === 'number') return precisionStyle(column.precision)
  if (column.kind === 'money') return STYLE.decimal
  return STYLE.general
}

function renderCell(ref: string, value: unknown, column: XlsxColumn): string {
  const tone = column.conditionalFormat ? cellTone(column.conditionalFormat, value) : null
  if (value === null || value === undefined || value === '') {
    return tone ? `<c r="${ref}" s="${tonedStyle(STYLE.general, tone)}"/>` : ''
  }
  const styleAttr = (base: number) => {
    const style = tonedStyle(base, tone)
    return style === 0 ? '' : ` s="${style}"`
  }
  switch (column.kind) {
    case 'number':
    case 'money': {
      const n = toNumeric(value)
      if (n !== null) return `<c r="${ref}"${styleAttr(numberStyle(column))}><v>${n}</v></c>`
      break
    }
    case 'date':
    case 'datetime': {
      const d = parseDateValue(value)
      if (d) {
        const serial = toExcelSerial(column.kind === 'datetime' ? toWallClockDate(d, column.timeZone) : d)
        const style = column.kind === 'date' ? STYLE.date : STYLE.datetime
        return `<c r="${ref}"${styleAttr(style)}><v>${column.kind === 'date' ? Math.floor(serial) : serial}</v></c>`
      }
      break
    }
    case 'boolean':
      if (typeof value === 'boolean') return `<c r="${ref}"${styleAttr(STYLE.general)} t="b"><v>${value ? 1 : 0}</v></c>`
      break
    default:
      break
  }
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return `<c r="${ref}"${styleAttr(STYLE.general)} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
}

function sheetHead(columns: readonly XlsxColumn[]): string {
  const header = columns
    .map((col, idx) => `<c r="${columnLetter(idx)}1" s="${STYLE.header}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(col.header)}</t></is></c>`)
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<sheetData><row r="1">${header}</row>`
  )
}

function sheetRows(columns: readonly XlsxColumn[], rows: ReadonlyArray<Record<string, unknown>>, firstRowNumber: number, merges?: MergeTracker): string {
  let out = ''
  rows.forEach((row, rowIdx) => {
    const r = firstRowNumber + rowIdx
    merges?.row(r, row)
    const cells = columns.map((col, colIdx) => renderCell(`${columnLetter(colIdx)}${r}`, row[col.key], col)).join('')
    out += `<row r="${r}">${cells}</row>`
  })
  return out
}

function lastColumnOf(columns: readonly XlsxColumn[]): string {
  return columnLetter(Math.max(0, columns.length - 1))
}

function filterRef(columns: readonly XlsxColumn[], dataRows: number): string {
  return `A1:${lastColumnOf(columns)}${dataRows + 1}`
}

function sheetTail(columns: readonly XlsxColumn[], dataRows: number, mergeCells = ''): string {
  return `</sheetData><autoFilter ref="${filterRef(columns, dataRows)}"/>${mergeCells}</worksheet>`
}

function topAligned(xfs: string): string {
  return xfs.replace(/<xf ([^>]*?)\/>/g, '<xf $1 applyAlignment="1"><alignment vertical="top"/></xf>')
}

function stylesXml(): string {
  const precisionFormats = Array.from({ length: MAX_PRECISION + 1 }, (_, p) =>
    `<numFmt numFmtId="${165 + p}" formatCode="${p === 0 ? '#,##0' : `#,##0.${'0'.repeat(p)}`}"/>`,
  ).join('')
  // Top-aligned cells: a group key merged down across its Details rows reads at the top of the block.
  const baseXfs = (fontId: number, fillId: number) => topAligned(baseXfList(fontId, fillId))
  const baseXfList = (fontId: number, fillId: number) => {
    const apply = fillId ? ` applyFill="1"` : ''
    const font = fontId ? ` applyFont="1"` : ''
    return (
      `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"${apply}${font}/>` +
      `<xf numFmtId="3" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1"${apply}${font}/>` +
      `<xf numFmtId="4" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1"${apply}${font}/>` +
      `<xf numFmtId="14" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1"${apply}${font}/>` +
      `<xf numFmtId="164" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1"${apply}${font}/>` +
      `<xf numFmtId="0" fontId="${fontId === 0 ? 1 : fontId}" fillId="${fillId}" borderId="0" xfId="0" applyFont="1"${apply}/>` +
      Array.from({ length: MAX_PRECISION + 1 }, (_, p) =>
        `<xf numFmtId="${165 + p}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0" applyNumberFormat="1"${apply}${font}/>`,
      ).join('')
    )
  }
  const toneFonts = CONDITIONAL_FORMAT_TONES.map((tone) => `<font><sz val="11"/><color rgb="FF${TONE_FILE_COLORS[tone].text}"/><name val="Calibri"/></font>`).join('')
  const toneFills = CONDITIONAL_FORMAT_TONES.map((tone) => `<fill><patternFill patternType="solid"><fgColor rgb="FF${TONE_FILE_COLORS[tone].fill}"/><bgColor indexed="64"/></patternFill></fill>`).join('')
  const toneXfs = CONDITIONAL_FORMAT_TONES.map((_, index) => baseXfs(2 + index, 2 + index)).join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<numFmts count="${MAX_PRECISION + 2}"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/>${precisionFormats}</numFmts>` +
    `<fonts count="${2 + CONDITIONAL_FORMAT_TONES.length}"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>${toneFonts}</fonts>` +
    `<fills count="${2 + CONDITIONAL_FORMAT_TONES.length}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${toneFills}</fills>` +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${BASE_STYLE_COUNT * (CONDITIONAL_FORMAT_TONES.length + 1)}">` +
    baseXfs(0, 0) +
    toneXfs +
    '</cellXfs></styleSheet>'
  )
}

/** Sheet names: `Report`, `Report (2)`, … — Excel-safe, ≤ 31 characters. */
export function xlsxSheetName(base: string | undefined, index: number): string {
  const clean = (base ?? 'Report').replace(/[\\/?*[\]:]/g, ' ').trim() || 'Report'
  if (index === 0) return clean.slice(0, 31)
  const suffix = ` (${index + 1})`
  return clean.slice(0, 31 - suffix.length) + suffix
}

type SheetMeta = { name: string; dataRows: number; lastColumn: string }

function packageMembers(sheets: readonly SheetMeta[]): ZipMember[] {
  const overrides = sheets
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('')
  const sheetEntries = sheets
    .map((sheet, i) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('')
  const definedNames = sheets
    .map((sheet, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${escapeXml(sheet.name.replace(/'/g, "''"))}'!$A$1:$${sheet.lastColumn}$${sheet.dataRows + 1}</definedName>`)
    .join('')
  const sheetRels = sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')
  return [
    deflatedMember(
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        overrides +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
    ),
    deflatedMember(
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    ),
    deflatedMember(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<sheets>${sheetEntries}</sheets><definedNames>${definedNames}</definedNames></workbook>`,
    ),
    deflatedMember(
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheetRels +
        `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        '</Relationships>',
    ),
    deflatedMember('xl/styles.xml', stylesXml()),
  ]
}

function rowsPerSheet(input: { maxRowsPerSheet?: number }): number {
  const max = input.maxRowsPerSheet
  return typeof max === 'number' && max > 0 ? Math.min(XLSX_MAX_DATA_ROWS, Math.floor(max)) : XLSX_MAX_DATA_ROWS
}

/** Serialize in-memory rows into an `.xlsx` workbook buffer. */
export function buildXlsx(input: XlsxSheetInput): Buffer {
  const limit = rowsPerSheet(input)
  const sheets: SheetMeta[] = []
  const sheetMembers: ZipMember[] = []
  const merges = createMergeTracker(input.columns, input.mergeDown)
  let start = 0
  do {
    const chunk = input.rows.slice(start, start + limit)
    const index = sheets.length
    sheets.push({ name: xlsxSheetName(input.sheetName, index), dataRows: chunk.length, lastColumn: lastColumnOf(input.columns) })
    const rowsXml = sheetRows(input.columns, chunk, 2, merges)
    sheetMembers.push(
      deflatedMember(
        `xl/worksheets/sheet${index + 1}.xml`,
        sheetHead(input.columns) + rowsXml + sheetTail(input.columns, chunk.length, merges.take()),
      ),
    )
    start += limit
  } while (start < input.rows.length)
  return assembleZip([...packageMembers(sheets), ...sheetMembers])
}

/** Incremental writer for one worksheet part: deflates XML as it arrives, keeps only compressed bytes. */
class SheetPartWriter {
  private readonly deflate: DeflateRaw = createDeflateRaw()
  private readonly chunks: Buffer[] = []
  private crcState = 0xffffffff
  private size = 0
  private readonly ended: Promise<void>

  constructor() {
    this.deflate.on('data', (chunk: Buffer) => this.chunks.push(chunk))
    this.ended = new Promise((resolve, reject) => {
      this.deflate.once('end', () => resolve())
      this.deflate.once('error', reject)
    })
  }

  async write(text: string): Promise<void> {
    if (!text) return
    const raw = Buffer.from(text, 'utf8')
    this.crcState = crc32Update(this.crcState, raw)
    this.size += raw.length
    if (!this.deflate.write(raw)) await new Promise<void>((resolve) => this.deflate.once('drain', () => resolve()))
  }

  async finish(name: string): Promise<ZipMember> {
    this.deflate.end()
    await this.ended
    return { name, data: this.chunks, method: 8, crc: crc32Final(this.crcState), uncompressedSize: this.size }
  }
}

export type XlsxStreamWriter = {
  writeRows(rows: ReadonlyArray<Record<string, unknown>>): Promise<void>
  finish(): Promise<Buffer>
  readonly rowCount: number
}

/** Page-by-page XLSX writer (background exports). Splits sheets at `maxRowsPerSheet`. */
export function createXlsxStreamWriter(input: Omit<XlsxSheetInput, 'rows'>): XlsxStreamWriter {
  const limit = rowsPerSheet(input)
  const sheets: SheetMeta[] = []
  const finished: ZipMember[] = []
  let current: SheetPartWriter | null = null
  let rowsInSheet = 0
  let total = 0
  const merges = createMergeTracker(input.columns, input.mergeDown)

  const openSheet = async () => {
    current = new SheetPartWriter()
    rowsInSheet = 0
    sheets.push({ name: xlsxSheetName(input.sheetName, sheets.length), dataRows: 0, lastColumn: lastColumnOf(input.columns) })
    await current.write(sheetHead(input.columns))
  }
  const closeSheet = async () => {
    if (!current) return
    const index = sheets.length - 1
    sheets[index].dataRows = rowsInSheet
    await current.write(sheetTail(input.columns, rowsInSheet, merges.take()))
    finished.push(await current.finish(`xl/worksheets/sheet${index + 1}.xml`))
    current = null
  }

  return {
    get rowCount() {
      return total
    },
    async writeRows(rows) {
      let offset = 0
      while (offset < rows.length) {
        if (!current || rowsInSheet >= limit) {
          await closeSheet()
          await openSheet()
        }
        const take = Math.min(limit - rowsInSheet, rows.length - offset)
        const slice = rows.slice(offset, offset + take)
        await current!.write(sheetRows(input.columns, slice, rowsInSheet + 2, merges))
        rowsInSheet += take
        total += take
        offset += take
      }
    },
    async finish() {
      if (!current) await openSheet()
      await closeSheet()
      return assembleZip([...packageMembers(sheets), ...finished])
    },
  }
}

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
