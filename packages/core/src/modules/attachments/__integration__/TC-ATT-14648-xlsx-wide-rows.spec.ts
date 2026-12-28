import { crc32 } from 'node:zlib'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const LOCAL_FILE_HEADER = 0x04034b50
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50
const END_OF_CENTRAL_DIRECTORY = 0x06054b50
const UTF8_NAMES_FLAG = 0x0800

type ExtractionPartition = { code: string; createdId: string | null }
type StoredEntry = { name: string; content: string }

function buildStoredZip(entries: StoredEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const raw = Buffer.from(entry.content, 'utf8')
    const name = Buffer.from(entry.name, 'utf8')
    const checksum = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_FILE_HEADER, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_NAMES_FLAG, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(raw.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    localParts.push(local, name, raw)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_DIRECTORY_ENTRY, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(UTF8_NAMES_FLAG, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(raw.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)

    offset += local.length + name.length + raw.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralDirectory, end])
}

function buildStoredXlsx(sheetName: string, rowsMarkup: string): Buffer {
  return buildStoredZip([
    {
      name: '[Content_Types].xml',
      content:
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      content:
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${RELATIONSHIPS_NS}">` +
        `<Relationship Id="rId1" Type="${OFFICE_RELS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content:
        `<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${OFFICE_RELS}"><sheets>` +
        `<sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content:
        `<Relationships xmlns="${RELATIONSHIPS_NS}">` +
        `<Relationship Id="rId1" Type="${OFFICE_RELS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<worksheet xmlns="${SPREADSHEET_NS}"><sheetData>${rowsMarkup}</sheetData></worksheet>`,
    },
  ])
}

async function prepareExtractionPartition(
  request: APIRequestContext,
  token: string,
): Promise<ExtractionPartition | null> {
  const code = `qa_xlsx_wide_${Date.now()}`
  const createResponse = await apiRequest(request, 'POST', '/api/attachments/partitions', {
    token,
    data: { code, title: 'QA XLSX wide rows', isPublic: false, requiresOcr: true },
  })
  if (createResponse.status() === 201) {
    const createBody = await readJsonSafe<{ item?: { id?: string } }>(createResponse)
    return { code, createdId: createBody?.item?.id ?? null }
  }
  expect(createResponse.status(), 'partition creation is either allowed or managed by the environment').toBe(403)
  const listResponse = await apiRequest(request, 'GET', '/api/attachments/partitions', { token })
  const listBody = await readJsonSafe<{ items?: Array<{ code: string; requiresOcr?: boolean }> }>(listResponse)
  const fallback = listBody?.items?.find((item) => item.code === 'privateAttachments')
  return fallback?.requiresOcr ? { code: fallback.code, createdId: null } : null
}

async function readAttachmentContent(
  request: APIRequestContext,
  token: string,
  attachmentId: string,
): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `/api/attachments/library/${encodeURIComponent(attachmentId)}`, {
    token,
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ item?: { content?: string | null } }>(response)
  return body?.item?.content ?? null
}

test.describe('TC-ATT-14648: XLSX wide-row uploads enforce cell budget before dense row allocation', () => {
  test('extracts normal column-A rows and bounds 40k sparse XFD-column rows without exhausting memory', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const recordId = `qa-xlsx-wide-${Date.now()}`
    const attachmentIds: string[] = []
    let partition: ExtractionPartition | null = null

    try {
      partition = await prepareExtractionPartition(request, token)
      if (!partition) {
        test.skip(true, 'No partition with text extraction (requiresOcr) is available in this environment')
        return
      }
      const partitionCode = partition.code

      const controlRows: string[] = []
      for (let rowNumber = 1; rowNumber <= 500; rowNumber += 1) {
        controlRows.push(
          `<row r="${rowNumber}"><c r="A${rowNumber}" t="inlineStr"><is><t>ctrl-${rowNumber}</t></is></c></row>`,
        )
      }
      const controlWorkbook = buildStoredXlsx('Control', controlRows.join(''))
      const controlUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'control-col-a.xlsx',
        mimeType: XLSX_MIME_TYPE,
        buffer: controlWorkbook,
        partitionCode,
      })
      attachmentIds.push(controlUploaded.id)
      const controlContent = await readAttachmentContent(request, token, controlUploaded.id)
      expect(controlContent).toContain('## Control')
      expect(controlContent).toContain('ctrl-1')
      expect(controlContent).toContain('ctrl-500')

      const mixedWideRows: string[] = []
      for (let rowNumber = 1; rowNumber <= 40_000; rowNumber += 1) {
        if (rowNumber <= 65) {
          mixedWideRows.push(
            `<row r="${rowNumber}"><c r="A${rowNumber}" t="inlineStr"><is><t>keep-${rowNumber}</t></is></c><c r="XFD${rowNumber}"/></row>`,
          )
        } else {
          mixedWideRows.push(`<row r="${rowNumber}"><c r="XFD${rowNumber}"/></row>`)
        }
      }
      const mixedWideWorkbook = buildStoredXlsx('MixedWide', mixedWideRows.join(''))
      expect(mixedWideWorkbook.length).toBeGreaterThan(900_000)

      const mixedStartedAt = Date.now()
      const mixedUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'mixed-wide-40k.xlsx',
        mimeType: XLSX_MIME_TYPE,
        buffer: mixedWideWorkbook,
        partitionCode,
      })
      const mixedElapsedMs = Date.now() - mixedStartedAt
      attachmentIds.push(mixedUploaded.id)

      expect(mixedElapsedMs).toBeLessThan(15_000)
      const mixedContent = await readAttachmentContent(request, token, mixedUploaded.id)
      expect(mixedContent).toContain('## MixedWide')
      expect(mixedContent).toContain('keep-1')
      expect(mixedContent).toContain('keep-61')
      expect(mixedContent).not.toContain('keep-62')

      const emptyWideRows: string[] = []
      for (let rowNumber = 1; rowNumber <= 40_000; rowNumber += 1) {
        emptyWideRows.push(`<row r="${rowNumber}"><c r="XFD${rowNumber}"/></row>`)
      }
      const emptyWideWorkbook = buildStoredXlsx('EmptyWide', emptyWideRows.join(''))
      expect(emptyWideWorkbook.length).toBeGreaterThan(900_000)

      const emptyStartedAt = Date.now()
      const emptyUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'empty-wide-40k.xlsx',
        mimeType: XLSX_MIME_TYPE,
        buffer: emptyWideWorkbook,
        partitionCode,
      })
      const emptyElapsedMs = Date.now() - emptyStartedAt
      attachmentIds.push(emptyUploaded.id)

      expect(emptyElapsedMs).toBeLessThan(15_000)
      expect(await readAttachmentContent(request, token, emptyUploaded.id)).toBeNull()

      const healthResponse = await apiRequest(request, 'GET', '/api/auth/profile', { token })
      expect(healthResponse.status()).toBe(200)
    } finally {
      for (const attachmentId of attachmentIds) {
        await deleteAttachmentIfExists(request, token, attachmentId)
      }
      if (partition?.createdId) {
        await apiRequest(request, 'DELETE', `/api/attachments/partitions?id=${encodeURIComponent(partition.createdId)}`, {
          token,
        })
      }
    }
  })
})
