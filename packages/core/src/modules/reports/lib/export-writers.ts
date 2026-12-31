import { createWriteStream, promises as fs, type WriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { formatCsvCell, type CrudExportColumn } from '@open-mercato/shared/lib/crud/exporters'
import { formatReportCsvCell, NDJSON_CONTENT_TYPE } from './export'
import { createXlsxStreamWriter, XLSX_CONTENT_TYPE, type XlsxColumn, type XlsxMergeDown } from './xlsx'

/**
 * Streaming export writers for background exports. Rows arrive page by
 * page; writers serialize each page immediately into a sink so the worker
 * never holds the whole row set. The temp-file sink keeps memory flat:
 * the finished file is streamed to storage from disk.
 */

/** A finished export left in its private temp file. Stream it from `filePath`, then `release()` it. */
export type ExportTempFile = {
  readonly filePath: string
  readonly size: number
  release(): Promise<void>
}

/** A finished export: bytes in memory (small files, XLSX, PDF) or a temp file (streamed CSV / NDJSON / JSON). */
export type ExportBody = Buffer | ExportTempFile

export function isExportTempFile(body: ExportBody): body is ExportTempFile {
  return !Buffer.isBuffer(body)
}

/** Remove a temp-file body; a no-op for an in-memory one. Never throws. */
export async function releaseExportBody(body: ExportBody | null | undefined): Promise<void> {
  if (body && isExportTempFile(body)) await body.release().catch(() => undefined)
}

/** The bytes of a body, read once from disk for a temp file (tests, small files). */
export async function exportBodyBytes(body: ExportBody): Promise<Buffer> {
  return isExportTempFile(body) ? fs.readFile(body.filePath) : body
}

export type ExportSink = {
  write(chunk: string | Buffer): Promise<void>
  finish(): Promise<ExportBody>
  discard(): Promise<void>
  readonly bytes: number
}

export function createMemorySink(): ExportSink {
  const chunks: Buffer[] = []
  let bytes = 0
  return {
    get bytes() {
      return bytes
    },
    async write(chunk) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      bytes += buffer.length
      chunks.push(buffer)
    },
    async finish() {
      return Buffer.concat(chunks)
    },
    async discard() {
      chunks.length = 0
    },
  }
}

/**
 * Sink backed by a private temp file (`os.tmpdir()`). `finish()` hands the file
 * over (the caller streams it to storage and releases it); `discard()` removes it.
 */
export function createTempFileSink(dir: string = tmpdir()): ExportSink {
  const filePath = path.join(dir, `om-reports-export-${randomUUID()}.part`)
  const stream: WriteStream = createWriteStream(filePath, { mode: 0o600 })
  const failed = new Promise<never>((_, reject) => stream.once('error', reject))
  failed.catch(() => undefined)
  let bytes = 0
  const close = () =>
    new Promise<void>((resolve, reject) => {
      stream.once('error', reject)
      stream.end(() => resolve())
    })
  const remove = () => fs.rm(filePath, { force: true })
  return {
    get bytes() {
      return bytes
    },
    async write(chunk) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      bytes += buffer.length
      if (!stream.write(buffer)) {
        await Promise.race([new Promise<void>((resolve) => stream.once('drain', () => resolve())), failed])
      }
    },
    async finish() {
      try {
        await close()
        const { size } = await fs.stat(filePath)
        let released = false
        return {
          filePath,
          size,
          async release() {
            if (released) return
            released = true
            await remove()
          },
        }
      } catch (err) {
        await remove().catch(() => undefined)
        throw err
      }
    },
    async discard() {
      // The file is opened asynchronously: wait until the stream is closed, or
      // an open that finishes after the delete would leave the file behind.
      if (!stream.closed) {
        await new Promise<void>((resolve) => {
          stream.once('close', () => resolve())
          stream.destroy()
        })
      }
      await remove()
    },
  }
}

export type RowFileWriter = {
  readonly contentType: string
  readonly fileExtension: string
  readonly rowCount: number
  writeRows(rows: ReadonlyArray<Record<string, unknown>>): Promise<void>
  finish(): Promise<ExportBody>
  discard(): Promise<void>
}

const CSV_BOM = '﻿'

/** RFC 4180 CSV with UTF-8 BOM and the numeric-safe formula guard (`formatReportCsvCell`). */
export function createCsvFileWriter(columns: readonly CrudExportColumn[], sink: ExportSink): RowFileWriter {
  let started = false
  let rowCount = 0
  const start = async () => {
    if (started) return
    started = true
    await sink.write(CSV_BOM + columns.map((column) => formatCsvCell(column.header)).join(','))
  }
  return {
    contentType: 'text/csv; charset=utf-8',
    fileExtension: 'csv',
    get rowCount() {
      return rowCount
    },
    async writeRows(rows) {
      await start()
      if (!rows.length) return
      let text = ''
      for (const row of rows) text += '\n' + columns.map((column) => formatReportCsvCell(row[column.field])).join(',')
      rowCount += rows.length
      await sink.write(text)
    },
    async finish() {
      await start()
      return sink.finish()
    },
    discard: () => sink.discard(),
  }
}

function projectRow(columns: readonly CrudExportColumn[], row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const column of columns) out[column.field] = row[column.field] ?? null
  return out
}

/** Newline-delimited JSON (one object per row, keyed by column field). */
export function createNdjsonFileWriter(columns: readonly CrudExportColumn[], sink: ExportSink): RowFileWriter {
  let rowCount = 0
  return {
    contentType: NDJSON_CONTENT_TYPE,
    fileExtension: 'ndjson',
    get rowCount() {
      return rowCount
    },
    async writeRows(rows) {
      if (!rows.length) return
      let text = ''
      for (const row of rows) text += JSON.stringify(projectRow(columns, row)) + '\n'
      rowCount += rows.length
      await sink.write(text)
    },
    finish: () => sink.finish(),
    discard: () => sink.discard(),
  }
}

/** JSON array (aggregated results, bounded by the group cap). */
export function createJsonFileWriter(columns: readonly CrudExportColumn[], sink: ExportSink): RowFileWriter {
  let rowCount = 0
  return {
    contentType: 'application/json; charset=utf-8',
    fileExtension: 'json',
    get rowCount() {
      return rowCount
    },
    async writeRows(rows) {
      if (!rows.length) return
      let text = ''
      for (const row of rows) text += (rowCount++ === 0 ? '[' : ',') + JSON.stringify(projectRow(columns, row))
      await sink.write(text)
    },
    async finish() {
      await sink.write(rowCount === 0 ? '[]' : ']')
      return sink.finish()
    },
    discard: () => sink.discard(),
  }
}

export function createXlsxFileWriter(columns: readonly XlsxColumn[], options: { sheetName?: string; maxRowsPerSheet?: number; mergeDown?: XlsxMergeDown } = {}): RowFileWriter {
  const writer = createXlsxStreamWriter({ columns, sheetName: options.sheetName, maxRowsPerSheet: options.maxRowsPerSheet, mergeDown: options.mergeDown })
  return {
    contentType: XLSX_CONTENT_TYPE,
    fileExtension: 'xlsx',
    get rowCount() {
      return writer.rowCount
    },
    writeRows: (rows) => writer.writeRows(rows),
    finish: () => writer.finish(),
    async discard() {},
  }
}
