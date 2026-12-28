/** @jest-environment node */
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { SpreadsheetTextLimits } from '../spreadsheetText'
import { buildArchive, packageRelationships } from './xlsxArchive'
import type { ArchiveEntryInput } from './xlsxArchive'

const mockReportError = jest.fn()
const streamXlsxRowsCalls: Array<Record<string, unknown>> = []

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('hucre/xlsx', () => {
  const actual = jest.requireActual('hucre/xlsx')
  return {
    ...actual,
    streamXlsxRows: jest.fn((input: unknown, options?: Record<string, unknown>) => {
      streamXlsxRowsCalls.push({ ...(options ?? {}) })
      return actual.streamXlsxRows(input, options)
    }),
  }
})

const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const baseLimits: SpreadsheetTextLimits = {
  maxUncompressedBytes: 5 * 1024 * 1024,
  maxSheets: 10,
  maxCells: 100_000,
  maxTextChars: 1_000_000,
}

let tempDir: string

function buildStoredWorkbook(
  sheets: Array<{ name: string; xml: string }>,
  options: { workbookPrefix?: string; extraWorkbookXml?: string; relTargetPrefix?: string } = {},
): Buffer {
  const relPrefix = options.relTargetPrefix ?? 'worksheets/'
  const entries: ArchiveEntryInput[] = [
    {
      name: '[Content_Types].xml',
      content:
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '</Types>',
    },
    packageRelationships('xl/workbook.xml'),
    {
      name: 'xl/workbook.xml',
      content:
        `<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${OFFICE_RELS}"><sheets>` +
        (options.extraWorkbookXml ?? '') +
        sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('') +
        '</sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content:
        `<Relationships xmlns="${RELATIONSHIPS_NS}">` +
        sheets
          .map(
            (_sheet, index) =>
              `<Relationship Id="rId${index + 1}" Type="${OFFICE_RELS}/worksheet" Target="${relPrefix}sheet${index + 1}.xml"/>`,
          )
          .join('') +
        '</Relationships>',
    },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      content: sheet.xml,
    })),
  ]
  return buildArchive(entries)
}

function wideRowsXml(rowCount: number, cellMarkup: (rowNumber: number) => string, prefix = ''): string {
  const tag = (name: string) => (prefix ? `${prefix}:${name}` : name)
  const nsAttr = prefix ? `xmlns:${prefix}="${SPREADSHEET_NS}"` : `xmlns="${SPREADSHEET_NS}"`
  const rows: string[] = []
  for (let rowNumber = 1; rowNumber <= rowCount; rowNumber += 1) {
    rows.push(`<${tag('row')} r="${rowNumber}">${cellMarkup(rowNumber)}</${tag('row')}>`)
  }
  return `<${tag('worksheet')} ${nsAttr}><${tag('sheetData')}>${rows.join('')}</${tag('sheetData')}></${tag('worksheet')}>`
}

async function extractFromArchive(
  name: string,
  archive: Buffer,
  limits: Partial<SpreadsheetTextLimits> = {},
): Promise<string | null> {
  const filePath = join(tempDir, `${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`)
  await fs.writeFile(filePath, archive)
  const { extractSpreadsheetText } = await import('../spreadsheetText')
  return extractSpreadsheetText(filePath, { ...baseLimits, ...limits })
}

beforeAll(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'spreadsheet-wide-rows-'))
})

afterAll(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

afterEach(() => {
  mockReportError.mockReset()
  streamXlsxRowsCalls.length = 0
})

describe('extractSpreadsheetText wide-row protection (#14648)', () => {
  it('sets maxRows <= 7 before streaming 500 stored rows with a cell in column XFD (maxCells: 100_000)', async () => {
    const archive = buildStoredWorkbook([
      { name: 'Wide', xml: wideRowsXml(500, (rowNumber) => `<c r="XFD${rowNumber}"/>`) },
    ])

    const result = await extractFromArchive('wide-500.xlsx', archive, { maxCells: 100_000 })

    expect(result).toBeNull()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(streamXlsxRowsCalls).toHaveLength(1)
    expect(typeof streamXlsxRowsCalls[0]?.maxRows).toBe('number')
    expect(streamXlsxRowsCalls[0]?.maxRows).toBeGreaterThanOrEqual(1)
    expect(streamXlsxRowsCalls[0]?.maxRows).toBeLessThanOrEqual(7)
  })

  it('extracts all 500 control rows with text in column A without truncating', async () => {
    const archive = buildStoredWorkbook([
      {
        name: 'Control',
        xml: wideRowsXml(500, (rowNumber) => `<c r="A${rowNumber}" t="inlineStr"><is><t>row-${rowNumber}</t></is></c>`),
      },
    ])

    const result = await extractFromArchive('control-500.xlsx', archive, { maxCells: 100_000 })

    expect(result).not.toBeNull()
    const lines = result!.split('\n')
    expect(lines).toHaveLength(501)
    expect(lines[0]).toBe('## Control')
    expect(lines[1]).toBe('row-1')
    expect(lines[500]).toBe('row-500')
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('preserves extracted text from rows before the cell cap on wide rows', async () => {
    const archive = buildStoredWorkbook([
      {
        name: 'Mixed',
        xml: wideRowsXml(
          500,
          (rowNumber) =>
            `<c r="A${rowNumber}" t="inlineStr"><is><t>item-${rowNumber}</t></is></c><c r="XFD${rowNumber}"/>`,
        ),
      },
    ])

    const result = await extractFromArchive('mixed-wide.xlsx', archive, { maxCells: 100_000 })

    expect(result).toBe(['## Mixed', 'item-1', 'item-2', 'item-3', 'item-4', 'item-5', 'item-6'].join('\n'))
    expect(streamXlsxRowsCalls[0]?.maxRows).toBe(7)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('caps prefixed worksheet tags, lowercase refs, entity-encoded refs, unquoted/valueless attrs, and implicit columns', async () => {
    const cases: Array<{ label: string; xml: string }> = [
      {
        label: 'prefixed tags',
        xml: wideRowsXml(100, (rowNumber) => `<x:c r="XFD${rowNumber}"/>`, 'x'),
      },
      {
        label: 'lowercase ref',
        xml: wideRowsXml(100, (rowNumber) => `<c r="xfd${rowNumber}"/>`),
      },
      {
        label: 'entity-encoded ref',
        xml: wideRowsXml(100, (rowNumber) => `<c r="&#88;FD${rowNumber}"/>`),
      },
      {
        label: 'unquoted ref after valueless attr',
        xml: wideRowsXml(100, (rowNumber) => `<c flag r=XFD${rowNumber}/>`),
      },
      {
        label: 'malformed ref falls back to 16384 columns',
        xml: wideRowsXml(100, (rowNumber) => `<c r="XFD!${rowNumber}"/>`),
      },
      {
        label: 'implicit column advancing from XFA to XFD',
        xml: wideRowsXml(100, (rowNumber) => `<c r="XFA${rowNumber}"/><c/><c/><c/>`),
      },
    ]

    for (const testCase of cases) {
      streamXlsxRowsCalls.length = 0
      const archive = buildStoredWorkbook([{ name: 'Edge', xml: testCase.xml }])
      await extractFromArchive(`${testCase.label}.xlsx`, archive, { maxCells: 100_000 })
      expect(streamXlsxRowsCalls).toHaveLength(1)
      expect(streamXlsxRowsCalls[0]?.maxRows).toBe(7)
    }
  })

  it('enforces remaining cell budget across multiple sheets and ignores commented decoy sheets', async () => {
    const archive = buildStoredWorkbook(
      [
        {
          name: 'First',
          xml: wideRowsXml(5, (rowNumber) => `<c r="A${rowNumber}" t="inlineStr"><is><t>s1-${rowNumber}</t></is></c><c r="XFD${rowNumber}"/>`),
        },
        {
          name: 'Second',
          xml: wideRowsXml(200, (rowNumber) => `<c r="A${rowNumber}" t="inlineStr"><is><t>s2-${rowNumber}</t></is></c><c r="XFD${rowNumber}"/>`),
        },
      ],
      {
        extraWorkbookXml: '<!-- <sheet name="Decoy" sheetId="99" r:id="rId99"/> -->',
        relTargetPrefix: '/xl/worksheets/',
      },
    )

    const result = await extractFromArchive('multi-sheet.xlsx', archive, { maxCells: 100_000 })

    expect(result).toBe(['## First', 's1-1', 's1-2', 's1-3', 's1-4', 's1-5', '## Second', 's2-1'].join('\n'))
    expect(streamXlsxRowsCalls).toHaveLength(2)
    expect(streamXlsxRowsCalls[0]?.maxRows).toBeUndefined()
    expect(streamXlsxRowsCalls[1]?.maxRows).toBe(2)
  })

  it('matches hucre workbook resolution when _rels/.rels has an id-less decoy relationship', async () => {
    const archive = buildArchive([
      {
        name: '[Content_Types].xml',
        content:
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        content:
          `<Relationships xmlns="${RELATIONSHIPS_NS}">` +
          `<Relationship Type="${OFFICE_RELS}/officeDocument" Target="xl/decoy.xml"/>` +
          `<Relationship Id="rId1" Type="${OFFICE_RELS}/officeDocument" Target="xl/real.xml"/>` +
          '</Relationships>',
      },
      {
        name: 'xl/decoy.xml',
        content: `<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${OFFICE_RELS}"><sheets><sheet name="Decoy" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/decoy.xml.rels',
        content: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${OFFICE_RELS}/worksheet" Target="worksheets/decoy.xml"/></Relationships>`,
      },
      {
        name: 'xl/worksheets/decoy.xml',
        content: wideRowsXml(1, () => '<c r="A1"/>'),
      },
      {
        name: 'xl/real.xml',
        content: `<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${OFFICE_RELS}"><sheets><sheet name="Real" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/real.xml.rels',
        content: `<Relationships xmlns="${RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="${OFFICE_RELS}/worksheet" Target="worksheets/real.xml"/></Relationships>`,
      },
      {
        name: 'xl/worksheets/real.xml',
        content: wideRowsXml(200, (rowNumber) => `<c r="XFD${rowNumber}"/>`),
      },
    ])

    await extractFromArchive('idless-decoy-rel.xlsx', archive, { maxCells: 100_000 })

    expect(streamXlsxRowsCalls).toHaveLength(1)
    expect(streamXlsxRowsCalls[0]?.maxRows).toBe(7)
  })

  it('handles 40,000 stored XFD rows (~962 KB) within default 1M cell budget without OOM', async () => {
    const archive = buildStoredWorkbook([
      {
        name: 'Attack',
        xml: wideRowsXml(40_000, (rowNumber) => `<c r="XFD${rowNumber}"/>`),
      },
    ])
    expect(archive.length).toBeGreaterThan(900_000)

    const started = performance.now()
    const result = await extractFromArchive('attack-40k.xlsx', archive, { maxCells: 1_000_000 })
    const elapsedMs = performance.now() - started

    expect(result).toBeNull()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(streamXlsxRowsCalls).toHaveLength(1)
    expect(streamXlsxRowsCalls[0]?.maxRows).toBe(62)
    expect(elapsedMs).toBeLessThan(5_000)
  })
})
