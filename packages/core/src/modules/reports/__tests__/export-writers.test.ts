import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildXlsx, createXlsxStreamWriter, xlsxSheetName, type XlsxColumn } from '../lib/xlsx'
import {
  createCsvFileWriter,
  createJsonFileWriter,
  createMemorySink,
  createNdjsonFileWriter,
  createTempFileSink,
  createXlsxFileWriter,
  exportBodyBytes,
  isExportTempFile,
} from '../lib/export-writers'
import { planExportColumns, reportExportFilename, normalizeReportFileFormat } from '../lib/export'
import { readZip, zipMethods } from './support/zip'

const columns: XlsxColumn[] = [
  { key: 'name', header: 'Name', kind: 'string' },
  { key: 'amount', header: 'Amount', kind: 'money', precision: 2 },
]

function sheetNames(files: Record<string, string>): string[] {
  return Object.keys(files).filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort()
}

describe('XLSX writers', () => {
  it('builds a DEFLATE-compressed workbook with a bold frozen header and an autofilter', () => {
    const buffer = buildXlsx({ sheetName: 'Sales', columns, rows: [{ name: 'A', amount: 12.5 }] })
    expect(zipMethods(buffer).every((method) => method === 8)).toBe(true)
    const files = readZip(buffer)
    const sheet = files['xl/worksheets/sheet1.xml']
    expect(sheet).toContain('<pane ySplit="1"')
    expect(sheet).toContain('<autoFilter ref="A1:B2"/>')
    expect(files['xl/workbook.xml']).toContain('_xlnm._FilterDatabase')
    expect(files['xl/styles.xml']).toContain('<b/>')
    expect(files['xl/styles.xml']).toContain('formatCode="#,##0.00"')
  })

  it('splits sheets exactly at the row boundary', () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({ name: `r${index}`, amount: index }))
    const files = readZip(buildXlsx({ sheetName: 'Data', columns, rows, maxRowsPerSheet: 2 }))
    expect(sheetNames(files)).toEqual(['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml'])
    expect(files['xl/workbook.xml']).toContain('name="Data (2)"')
    expect(files['xl/worksheets/sheet3.xml']).toContain('r4')
    expect(files['xl/worksheets/sheet3.xml']).not.toContain('r3')
    const exact = readZip(buildXlsx({ sheetName: 'Data', columns, rows: rows.slice(0, 4), maxRowsPerSheet: 2 }))
    expect(sheetNames(exact)).toHaveLength(2)
  })

  it('streams pages into the same workbook the one-shot builder produces', async () => {
    const rows = Array.from({ length: 7 }, (_, index) => ({ name: `r${index}`, amount: index * 1.5 }))
    const writer = createXlsxStreamWriter({ sheetName: 'Data', columns, maxRowsPerSheet: 3 })
    await writer.writeRows(rows.slice(0, 4))
    await writer.writeRows(rows.slice(4))
    expect(writer.rowCount).toBe(7)
    const streamed = readZip(await writer.finish())
    const oneShot = readZip(buildXlsx({ sheetName: 'Data', columns, rows, maxRowsPerSheet: 3 }))
    expect(streamed).toEqual(oneShot)
  })

  it('names split sheets within the 31-character Excel limit', () => {
    expect(xlsxSheetName('Quarterly revenue by region and channel', 1).length).toBeLessThanOrEqual(31)
    expect(xlsxSheetName('Sales', 2)).toBe('Sales (3)')
  })

  it('an empty stream still produces one valid sheet', async () => {
    const writer = createXlsxFileWriter(columns, { sheetName: 'Empty' })
    const files = readZip(await exportBodyBytes(await writer.finish()))
    expect(sheetNames(files)).toEqual(['xl/worksheets/sheet1.xml'])
  })
})

describe('row file writers', () => {
  const crudColumns = [
    { field: 'name', header: 'Name' },
    { field: 'amount', header: 'Amount' },
  ]

  it('CSV keeps negative numbers numeric and guards formulas, with a BOM', async () => {
    const writer = createCsvFileWriter(crudColumns, createMemorySink())
    await writer.writeRows([{ name: '=1+1', amount: '-12.50' }])
    await writer.writeRows([{ name: 'B', amount: -3 }])
    const text = (await exportBodyBytes(await writer.finish())).toString('utf8')
    expect(text.charCodeAt(0)).toBe(0xfeff)
    const lines = text.slice(1).trim().split(/\r?\n/)
    expect(lines[0]).toBe('Name,Amount')
    expect(lines[1]).toBe("'=1+1,-12.50")
    expect(lines[2]).toBe('B,-3')
    expect(writer.rowCount).toBe(2)
  })

  it('NDJSON writes one object per line with labelled keys only', async () => {
    const writer = createNdjsonFileWriter(crudColumns, createMemorySink())
    await writer.writeRows([{ name: 'A', amount: 1, hidden: 'x' }, { name: 'B', amount: 2 }])
    expect(writer.fileExtension).toBe('ndjson')
    const lines = (await exportBodyBytes(await writer.finish())).toString('utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(lines).toEqual([{ name: 'A', amount: 1 }, { name: 'B', amount: 2 }])
  })

  it('JSON writes a single array across pages', async () => {
    const writer = createJsonFileWriter(crudColumns, createMemorySink())
    await writer.writeRows([{ name: 'A', amount: 1 }])
    await writer.writeRows([{ name: 'B', amount: 2 }])
    expect(JSON.parse((await exportBodyBytes(await writer.finish())).toString('utf8'))).toEqual([{ name: 'A', amount: 1 }, { name: 'B', amount: 2 }])
  })

  it('the temp-file sink is private, kept after finish until released, and removed on discard', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reports-sink-'))
    try {
      const sink = createTempFileSink(dir)
      await sink.write('hello ')
      let entries: string[] = []
      for (let attempt = 0; attempt < 50 && !entries.length; attempt += 1) {
        entries = await fs.readdir(dir)
        if (!entries.length) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const [file] = entries
      expect((await fs.stat(path.join(dir, file))).mode & 0o077).toBe(0)
      await sink.write(Buffer.from('world'))
      expect(sink.bytes).toBe(11)
      const finished = await sink.finish()
      // The finished file stays on disk to be streamed to storage, until released.
      expect(isExportTempFile(finished)).toBe(true)
      if (!isExportTempFile(finished)) throw new Error('expected a temp file')
      expect(finished.size).toBe(11)
      expect((await exportBodyBytes(finished)).toString('utf8')).toBe('hello world')
      expect(await fs.readdir(dir)).toEqual([file])
      await finished.release()
      await finished.release()
      expect(await fs.readdir(dir)).toEqual([])
      const discarded = createTempFileSink(dir)
      await discarded.write('x')
      await discarded.discard()
      expect(await fs.readdir(dir)).toEqual([])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('export column planning', () => {
  it('uses translated labels and adds a currency column next to money values', () => {
    const plan = planExportColumns(
      [{ field: 'total', header: 'Total' }, { field: 'region', header: 'Region' }],
      [
        { key: 'total', kind: 'money', currencyField: 'currency_code', labelKey: 'x.total' },
        { key: 'region', kind: 'string', labelKey: 'x.region' },
      ] as never,
      (key, fallback) => ({ 'x.total': 'Gesamt', 'x.region': 'Region DE', 'reports.export.currencyColumn': 'Währung' } as Record<string, string>)[key] ?? fallback,
    )
    expect(plan.columns).toEqual([
      { field: 'total', header: 'Gesamt' },
      { field: 'total__currency', header: 'Gesamt Währung' },
      { field: 'region', header: 'Region DE' },
    ])
    expect(plan.mapRow({ total: 5, region: 'EU', currency_code: 'EUR' })).toMatchObject({ total__currency: 'EUR' })
  })

  it('normalizes file formats and names files by extension', () => {
    expect(normalizeReportFileFormat('PDF')).toBe('pdf')
    expect(normalizeReportFileFormat('xml')).toBeNull()
    expect(reportExportFilename('Q1 / Sales', 'pdf')).toMatch(/\.pdf$/)
    expect(reportExportFilename('Q1', 'json', 'ndjson')).toMatch(/\.ndjson$/)
  })
})
